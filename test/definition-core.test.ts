import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  makeIdentityDir,
  writeIdentity,
  writeFile,
  wakeCfg,
  captureOutput,
  rmrf,
} from "./helpers.js";
import { loadIdentity, parseIdentityJson } from "../src/identity.js";
import { loadWakeConfig, parseWakeJson, runWake } from "../src/wake.js";
import { exportIdentity } from "../src/export.js";
import { importIdentity } from "../src/import.js";
import { sha256Hex } from "../src/util/text.js";
import { TEST_UID } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const REPO_ROOT = path.resolve(path.dirname(CLI), "..", "..");
const TMP_ROOT = path.join(REPO_ROOT, "tests", ".tmp");

/** All temp state lives under tests/.tmp and is removed by t.after. */
function makeTmp(t: { after: (fn: () => void) => void }, prefix = "d1a-"): string {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, prefix));
  t.after(() => rmrf(dir));
  return dir;
}

function runCli(
  home: string,
  args: string[],
  input?: string
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, AGENT_IDENTITY_HOME: home },
    encoding: "utf8",
    timeout: 30000,
    ...(input !== undefined ? { input } : {}),
  });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

function runCliAsync(
  home: string,
  args: string[]
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, AGENT_IDENTITY_HOME: home },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ status: code, stdout, stderr }));
  });
}

function initHome(t: { after: (fn: () => void) => void }, id = "nova"): { home: string; dir: string } {
  const home = makeTmp(t);
  const res = runCli(home, ["init", id]);
  assert.equal(res.status, 0, res.stderr);
  return { home, dir: path.join(home, "identities", id) };
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
}

function readHistory(dir: string): Array<Record<string, unknown>> {
  const file = path.join(dir, "definition-history.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

// ---------------------------------------------------------------------------
// schema
// ---------------------------------------------------------------------------

test("definition schema: missing/empty/whitespace/normal multiline accepted; non-string rejected", () => {
  const base = { schema: 1, uid: TEST_UID, id: "x", name: "X" };
  // Old identity with no definition key still validates.
  assert.equal("definition" in parseIdentityJson(JSON.stringify(base)), false);
  // Empty and whitespace-only are accepted (treated as not written by consumers).
  for (const value of ["", "   \n\t "]) {
    assert.equal(
      parseIdentityJson(JSON.stringify({ ...base, definition: value })).definition,
      value
    );
  }
  const text = "我是远。\n第二行：保持直接。\n\n- 先查证再回答";
  assert.equal(
    parseIdentityJson(JSON.stringify({ ...base, definition: text })).definition,
    text
  );
  for (const bad of [1, null, true, ["a"], { a: 1 }]) {
    assert.throws(
      () => parseIdentityJson(JSON.stringify({ ...base, definition: bad })),
      (err: { code?: string }) => err.code === "SCHEMA_INVALID",
      `definition=${JSON.stringify(bad)} must be rejected`
    );
  }
});

test("wake.json include accepts definition; unknown values still rejected", () => {
  const ok = parseWakeJson(
    JSON.stringify({
      schema: 1,
      events: {
        session_start: { include: ["persona", "definition", "handoff", "provider"] },
      },
    })
  );
  assert.deepEqual(ok.events?.session_start?.include, [
    "persona", "definition", "handoff", "provider",
  ]);
  assert.throws(
    () =>
      parseWakeJson(
        JSON.stringify({
          schema: 1,
          events: { session_start: { include: ["persona", "definitions"] } },
        })
      ),
    (err: { code?: string }) => err.code === "SCHEMA_INVALID"
  );
});

// ---------------------------------------------------------------------------
// CLI: show / init
// ---------------------------------------------------------------------------

test("define show on an identity without definition: exit 0, empty stdout, json version 0", async (t) => {
  const { home, dir } = initHome(t);
  const plain = runCli(home, ["define", "show", "nova"]);
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout, "\n");
  const json = runCli(home, ["define", "show", "nova", "--json"]);
  assert.equal(json.status, 0, json.stderr);
  const info = JSON.parse(json.stdout) as Record<string, unknown>;
  assert.equal(info.identity_id, "nova");
  assert.equal(info.version, 0);
  assert.equal(info.definition, "");
  assert.equal("updated_at" in info, false);
  assert.equal("updated_by" in info, false);
  // whitespace-only definition is treated as not written.
  writeFile(
    path.join(dir, "identity.json"),
    JSON.stringify({ ...readJson(path.join(dir, "identity.json")), definition: "  \n " }, null, 2) + "\n"
  );
  const blank = runCli(home, ["define", "show", "nova", "--json"]);
  assert.equal((JSON.parse(blank.stdout) as { definition: string }).definition, "");
});

test("init without --definition is identical to v0.3.1 layout (no definition key, no history file)", (t) => {
  const { dir } = initHome(t);
  const cfg = readJson(path.join(dir, "identity.json"));
  assert.deepEqual(Object.keys(cfg), ["schema", "uid", "id", "name", "created_at"]);
  assert.equal(fs.existsSync(path.join(dir, "definition-history.jsonl")), false);
  const show = fs.readFileSync(path.join(dir, "identity.json"), "utf8");
  assert.equal(show.endsWith("\n"), true);
});

test("init --definition writes identity.json.definition and history version 1 (author user)", (t) => {
  const home = makeTmp(t);
  const text = "我是 Nova。\n保持诚实。";
  const res = runCli(home, ["init", "nova", "--definition", text]);
  assert.equal(res.status, 0, res.stderr);
  const dir = path.join(home, "identities", "nova");
  const cfg = loadIdentity(dir);
  assert.equal(cfg.definition, text);
  assert.equal(cfg.name, "nova");
  const hist = readHistory(dir);
  assert.equal(hist.length, 1);
  assert.equal(hist[0]!.version, 1);
  assert.equal(hist[0]!.author, "user");
  assert.equal(hist[0]!.text, text);
  assert.equal(hist[0]!.at, cfg.created_at);
  assert.equal(hist[0]!.reason, undefined);
  const show = runCli(home, ["define", "show", "nova", "--json"]);
  const info = JSON.parse(show.stdout) as Record<string, unknown>;
  assert.equal(info.version, 1);
  assert.equal(info.updated_by, "user");
  assert.equal(info.updated_at, cfg.created_at);
});

test("init --definition-file reads the file; blank definition is not written; both flags rejected", (t) => {
  const home = makeTmp(t);
  const file = path.join(home, "def.txt");
  fs.writeFileSync(file, "从文件来的定义\n带换行", "utf8");
  const res = runCli(home, ["init", "nova", "--definition-file", file]);
  assert.equal(res.status, 0, res.stderr);
  const dir = path.join(home, "identities", "nova");
  assert.equal(loadIdentity(dir).definition, "从文件来的定义\n带换行");
  assert.equal(readHistory(dir).length, 1);

  const blank = runCli(home, ["init", "blank", "--definition", "   \n "]);
  assert.equal(blank.status, 0, blank.stderr);
  const bdir = path.join(home, "identities", "blank");
  assert.equal("definition" in readJson(path.join(bdir, "identity.json")), false);
  assert.equal(fs.existsSync(path.join(bdir, "definition-history.jsonl")), false);

  const both = runCli(home, ["init", "both", "--definition", "x", "--definition-file", file]);
  assert.notEqual(both.status, 0);
  assert.match(both.stderr, /INVALID_ARGS/);
  assert.equal(fs.existsSync(path.join(home, "identities", "both", "identity.json")), false);
});

test("show displays definition state (none vs chars)", async (t) => {
  const { home } = initHome(t);
  // show command itself (not define show)
  const showMod = await import("../src/commands/show.js");
  const prev = process.env.AGENT_IDENTITY_HOME;
  process.env.AGENT_IDENTITY_HOME = home;
  try {
    const out1 = await captureOutput(() => showMod.run(["nova"]));
    assert.match(out1.stdout, /definition: \(none\)/);
    const set = runCli(home, [
      "define", "set", "nova", "--author", "user", "--expect-version", "0", "--text", "四个汉字",
    ]);
    assert.equal(set.status, 0, set.stderr);
    const out2 = await captureOutput(() => showMod.run(["nova"]));
    assert.match(out2.stdout, /definition: 4 chars/);
  } finally {
    process.env.AGENT_IDENTITY_HOME = prev;
  }
});

// ---------------------------------------------------------------------------
// CLI: set / history / revert
// ---------------------------------------------------------------------------

test("define set --text: version 1, json receipt, history appended, other fields untouched", (t) => {
  const { home, dir } = initHome(t);
  const before = readJson(path.join(dir, "identity.json"));
  const text = "我是远，example 工程的维护线。\n先查证，再回答。\n";
  const res = runCli(home, [
    "define", "set", "nova", "--author", "user", "--expect-version", "0",
    "--reason", "初始定义", "--text", text, "--json",
  ]);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, "");
  const receipt = JSON.parse(res.stdout) as Record<string, unknown>;
  assert.equal(receipt.identity_id, "nova");
  assert.equal(receipt.version, 1);
  assert.equal(receipt.author, "user");
  assert.equal(receipt.reason, "初始定义");
  assert.equal(receipt.definition, text); // trailing newline preserved verbatim
  const after = readJson(path.join(dir, "identity.json"));
  assert.equal(after.definition, text);
  assert.equal(after.name, before.name);
  assert.equal(after.uid, before.uid);
  assert.equal(after.id, before.id);
  assert.equal(after.created_at, before.created_at);
  // Persona file created by init is not modified.
  assert.match(fs.readFileSync(path.join(dir, "persona", "00-base.md"), "utf8"), /# nova/);
  const hist = readHistory(dir);
  assert.equal(hist.length, 1);
  assert.equal(hist[0]!.version, 1);
  assert.equal(hist[0]!.author, "user");
  assert.equal(hist[0]!.reason, "初始定义");
  assert.equal(hist[0]!.text, text);
  assert.equal(typeof hist[0]!.at, "string");
  assert.equal(fs.readdirSync(dir).some((n) => n.endsWith(".tmp") || n.endsWith(".lock")), false);
  // Plain text stdout receipt carries the new version.
  const set2 = runCli(home, [
    "define", "set", "nova", "--author", "agent", "--expect-version", "1", "--text", "第二版",
  ]);
  assert.equal(set2.status, 0, set2.stderr);
  assert.match(set2.stdout, /version 2/);
  assert.equal(loadIdentity(dir).definition, "第二版");
});

test("define set sources: --file, --file -, --stdin; exactly one source required", (t) => {
  const { home, dir } = initHome(t);
  const file = path.join(home, "src.txt");
  fs.writeFileSync(file, "文件来源\r\n保留内容", "utf8");
  let res = runCli(home, [
    "define", "set", "nova", "--author", "user", "--expect-version", "0", "--file", file,
  ]);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(loadIdentity(dir).definition, "文件来源\r\n保留内容");

  res = runCli(
    home,
    ["define", "set", "nova", "--author", "agent", "--expect-version", "1", "--stdin"],
    "标准输入来源\n"
  );
  assert.equal(res.status, 0, res.stderr);
  assert.equal(loadIdentity(dir).definition, "标准输入来源\n");

  res = runCli(
    home,
    ["define", "set", "nova", "--author", "agent", "--expect-version", "2", "--file", "-"],
    "短横线读 stdin"
  );
  assert.equal(res.status, 0, res.stderr);
  assert.equal(loadIdentity(dir).definition, "短横线读 stdin");

  for (const argv of [
    [], // no source
    ["--text", "a", "--stdin"],
    ["--text", "a", "--file", file],
    ["--file", file, "--stdin"],
  ]) {
    const bad = runCli(home, [
      "define", "set", "nova", "--author", "user", "--expect-version", "3", ...argv,
    ]);
    assert.notEqual(bad.status, 0, JSON.stringify(argv));
    assert.match(bad.stderr, /DEFINITION_INVALID/);
  }
  assert.equal(loadIdentity(dir).definition, "短横线读 stdin");
  assert.equal(readHistory(dir).length, 3);
});

test("define set argument validation: author, expect-version, missing file", (t) => {
  const { home, dir } = initHome(t);
  const before = fs.readFileSync(path.join(dir, "identity.json"), "utf8");
  const base = ["define", "set", "nova", "--text", "x"];
  for (const author of [undefined, "admin", "User", ""]) {
    const args = ["--expect-version", "0", ...(author !== undefined ? ["--author", author] : [])];
    const res = runCli(home, [...base, ...args]);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /DEFINITION_INVALID/);
  }
  for (const extra of [
    ["--author", "user", "--text", "x"], // expect-version missing
    ["--author", "user", "--expect-version", "abc", "--text", "x"],
    ["--author", "user", "--expect-version", "-1", "--text", "x"],
    ["--author", "user", "--expect-version", "1.5", "--text", "x"],
  ]) {
    const res = runCli(home, ["define", "set", "nova", ...extra]);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /INVALID_ARGS/);
  }
  const missing = runCli(home, [
    "define", "set", "nova", "--author", "user", "--expect-version", "0", "--file", path.join(home, "nope.txt"),
  ]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /DEFINITION_INVALID/);
  // None of the failures touched disk.
  assert.equal(fs.readFileSync(path.join(dir, "identity.json"), "utf8"), before);
  assert.equal(fs.existsSync(path.join(dir, "definition-history.jsonl")), false);
});

test("expect-version conflict: DEFINITION_VERSION_CONFLICT, exit != 0, nothing written", (t) => {
  const { home, dir } = initHome(t);
  const ok = runCli(home, [
    "define", "set", "nova", "--author", "user", "--expect-version", "0", "--text", "v1",
  ]);
  assert.equal(ok.status, 0, ok.stderr);
  const idFile = path.join(dir, "identity.json");
  const histFile = path.join(dir, "definition-history.jsonl");
  const beforeId = fs.readFileSync(idFile, "utf8");
  const beforeHist = fs.readFileSync(histFile, "utf8");
  for (const expect of ["0", "2"]) {
    const res = runCli(home, [
      "define", "set", "nova", "--author", "user", "--expect-version", expect, "--text", "nope",
    ]);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /^DEFINITION_VERSION_CONFLICT:/m);
  }
  // revert with a stale expect-version also refuses without touching anything.
  const rev = runCli(home, [
    "define", "revert", "nova", "0", "--author", "user", "--expect-version", "0",
  ]);
  assert.notEqual(rev.status, 0);
  assert.match(rev.stderr, /^DEFINITION_VERSION_CONFLICT:/m);
  assert.equal(fs.readFileSync(idFile, "utf8"), beforeId);
  assert.equal(fs.readFileSync(histFile, "utf8"), beforeHist);
});

test("empty/whitespace definition clears: version increments, key removed, wake section gone", async (t) => {
  const { home, dir } = initHome(t);
  writeFile(path.join(dir, "persona", "00-base.md"), "P");
  writeFile(path.join(dir, "handoff.md"), "H");
  let res = runCli(home, [
    "define", "set", "nova", "--author", "user", "--expect-version", "0", "--text", "定义正文",
  ]);
  assert.equal(res.status, 0, res.stderr);
  let r = await runWake({
    identityDir: dir, cfg: loadIdentity(dir), wakeConfig: null, stateDir: home,
  });
  assert.ok(r.text.includes("## 身份定义\n\n定义正文"));

  res = runCli(home, [
    "define", "set", "nova", "--author", "user", "--expect-version", "1", "--text", "  \n\t ",
  ]);
  assert.equal(res.status, 0, res.stderr);
  assert.equal("definition" in readJson(path.join(dir, "identity.json")), false);
  assert.equal(readHistory(dir).length, 2);
  assert.equal(readHistory(dir)[1]!.text, "");
  r = await runWake({
    identityDir: dir, cfg: loadIdentity(dir), wakeConfig: null, stateDir: home,
  });
  assert.ok(!r.text.includes("身份定义"));
  assert.ok(!r.text.includes("\n\n\n"));
  const show = JSON.parse(runCli(home, ["define", "show", "nova", "--json"]).stdout) as Record<string, unknown>;
  assert.equal(show.version, 2);
  assert.equal(show.definition, "");
});

test("history: ascending versions, text mode truncation hint, json full text", (t) => {
  const { home } = initHome(t);
  runCli(home, ["define", "set", "nova", "--author", "user", "--expect-version", "0", "--text", "第一版短"]);
  const long = "长".repeat(260) + "\n末尾";
  runCli(home, [
    "define", "set", "nova", "--author", "agent", "--expect-version", "1", "--reason", "加长", "--text", long,
  ]);
  const json = runCli(home, ["define", "history", "nova", "--json"]);
  assert.equal(json.status, 0, json.stderr);
  const list = JSON.parse(json.stdout) as Array<Record<string, unknown>>;
  assert.deepEqual(list.map((e) => e.version), [1, 2]);
  assert.deepEqual(list.map((e) => e.author), ["user", "agent"]);
  assert.equal(list[0]!.reason, "");
  assert.equal(list[0]!.text, "第一版短");
  assert.equal(list[1]!.reason, "加长");
  assert.equal(list[1]!.text, long);
  for (const e of list) assert.equal(typeof e.at, "string");

  const text = runCli(home, ["define", "history", "nova"]);
  assert.equal(text.status, 0, text.stderr);
  assert.ok(text.stdout.includes("v1"));
  assert.ok(text.stdout.includes("v2"));
  assert.ok(text.stdout.indexOf("v1") < text.stdout.indexOf("v2"));
  assert.ok(text.stdout.includes("第一版短"));
  assert.ok(text.stdout.includes("preview truncated"));
  assert.ok(!text.stdout.includes("末尾"));
});

test("history with no versions prints a notice (exit 0); absent identity is an error", (t) => {
  const { home } = initHome(t);
  const empty = runCli(home, ["define", "history", "nova"]);
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, /no definition history/);
  const emptyJson = runCli(home, ["define", "history", "nova", "--json"]);
  assert.deepEqual(JSON.parse(emptyJson.stdout), []);
  const missing = runCli(home, ["define", "show", "nobody"]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /IDENTITY_MISSING/);
});

test("revert to an older version and to version 0; missing version fails without writes", (t) => {
  const { home, dir } = initHome(t);
  const set = (v: string, text: string) =>
    runCli(home, [
      "define", "set", "nova", "--author", "user", "--expect-version", v, "--text", text,
    ]);
  assert.equal(set("0", "A版").status, 0);
  assert.equal(set("1", "B版").status, 0);
  const idFile = path.join(dir, "identity.json");
  const histFile = path.join(dir, "definition-history.jsonl");
  const snapId = fs.readFileSync(idFile, "utf8");
  const snapHist = fs.readFileSync(histFile, "utf8");

  const missing = runCli(home, [
    "define", "revert", "nova", "99", "--author", "agent", "--expect-version", "2",
  ]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /^DEFINITION_VERSION_NOT_FOUND:/m);
  assert.equal(fs.readFileSync(idFile, "utf8"), snapId);
  assert.equal(fs.readFileSync(histFile, "utf8"), snapHist);

  const rev = runCli(home, [
    "define", "revert", "nova", "1", "--author", "agent", "--expect-version", "2",
    "--reason", "回滚", "--json",
  ]);
  assert.equal(rev.status, 0, rev.stderr);
  const receipt = JSON.parse(rev.stdout) as Record<string, unknown>;
  assert.equal(receipt.version, 3);
  assert.equal(receipt.author, "agent");
  assert.equal(receipt.definition, "A版");
  assert.equal(receipt.restored_from, 1);
  assert.equal(loadIdentity(dir).definition, "A版");
  let hist = readHistory(dir);
  assert.deepEqual(hist.map((h) => h.version), [1, 2, 3]);
  assert.deepEqual(hist.map((h) => h.text), ["A版", "B版", "A版"]);
  assert.equal(hist[2]!.author, "agent");
  assert.equal(hist[2]!.reason, "回滚");

  const toZero = runCli(home, [
    "define", "revert", "nova", "0", "--author", "user", "--expect-version", "3",
  ]);
  assert.equal(toZero.status, 0, toZero.stderr);
  assert.match(toZero.stdout, /version 4/);
  assert.equal("definition" in readJson(idFile), false);
  hist = readHistory(dir);
  assert.deepEqual(hist.map((h) => h.version), [1, 2, 3, 4]);
  assert.equal(hist[3]!.text, "");
  // Reverting from a never-written identity to 0 still creates version 1.
  const freshHome = makeTmp(t);
  assert.equal(runCli(freshHome, ["init", "bare"]).status, 0);
  const bare = runCli(freshHome, [
    "define", "revert", "bare", "0", "--author", "user", "--expect-version", "0",
  ]);
  assert.equal(bare.status, 0, bare.stderr);
  assert.equal(readHistory(path.join(freshHome, "identities", "bare")).length, 1);
});

test("soft cap 800 code points: no warning at 800, warning at 801, text kept in full", (t) => {
  const { home, dir } = initHome(t);
  const atCap = "定".repeat(800);
  const ok = runCli(home, [
    "define", "set", "nova", "--author", "user", "--expect-version", "0", "--text", atCap,
  ]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stderr, "");
  assert.equal(loadIdentity(dir).definition, atCap);

  // Emoji count as single Unicode code points: 801 astral chars exceed the cap.
  const over = "🐋".repeat(801);
  const res = runCli(home, [
    "define", "set", "nova", "--author", "agent", "--expect-version", "1", "--text", over,
  ]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /DEFINITION_OVER_SOFT_LIMIT/);
  assert.equal(loadIdentity(dir).definition, over);
  assert.equal(readHistory(dir)[1]!.text, over);
  const show = runCli(home, ["define", "show", "nova"]);
  assert.match(show.stderr, /DEFINITION_OVER_SOFT_LIMIT/);
  assert.equal(show.stdout, over + "\n");
  const initOver = runCli(home, ["init", "big", "--definition", "字".repeat(801)]);
  assert.equal(initOver.status, 0, initOver.stderr);
  assert.match(initOver.stderr, /DEFINITION_OVER_SOFT_LIMIT/);
});

test("concurrent writers with the same expect-version: exactly one succeeds", async (t) => {
  const { home, dir } = initHome(t);
  const args = (text: string) => [
    "define", "set", "nova", "--author", "user", "--expect-version", "0", "--text", text,
  ];
  const results = await Promise.all([
    runCliAsync(home, args("并发甲")),
    runCliAsync(home, args("并发乙")),
  ]);
  const ok = results.filter((r) => r.status === 0);
  const conflicts = results.filter(
    (r) => r.status !== 0 && /DEFINITION_VERSION_CONFLICT/.test(r.stderr)
  );
  assert.equal(ok.length, 1, JSON.stringify(results));
  assert.equal(conflicts.length, 1, JSON.stringify(results));
  const hist = readHistory(dir);
  assert.equal(hist.length, 1);
  assert.equal(hist[0]!.version, 1);
  assert.equal(loadIdentity(dir).definition, hist[0]!.text);
  assert.equal(fs.readdirSync(dir).some((n) => n.endsWith(".tmp") || n.endsWith(".lock")), false);
});

// ---------------------------------------------------------------------------
// wake injection
// ---------------------------------------------------------------------------

async function wakeAt(
  dir: string,
  stateDir: string,
  wakeConfig: unknown = null,
  extra: Record<string, unknown> = {}
) {
  return runWake({
    identityDir: dir,
    cfg: loadIdentity(dir),
    wakeConfig: wakeConfig as never,
    stateDir,
    recallFn: extra.recallFn as never,
    strict: extra.strict as boolean | undefined,
  });
}

test("wake: definition is its own section persona → 身份定义 → handoff → provider, body verbatim", async (t) => {
  const home = makeTmp(t);
  const dir = makeIdentityDir(home);
  const definition = "我是远。\n\n先查证，再回答。\n  - 保留缩进与末尾换行\n";
  writeIdentity(dir, { name: "Nova", definition, description: "seed" });
  writeFile(path.join(dir, "persona", "00-base.md"), "You are Nova.");
  writeFile(path.join(dir, "handoff.md"), "Continuing work.");
  const recallFn = async () => ({
    text: "RECALLED", items: [], sources: ["mem"], warnings: [],
  });
  const wc = wakeCfg({
    events: { session_start: { include: ["persona", "definition", "handoff", "provider"] } },
  });
  const r = await wakeAt(dir, home, wc, { recallFn });
  assert.deepEqual(r.sections.map((s) => s.kind), ["persona", "definition", "handoff", "provider"]);
  const order = ["## Persona", "## 身份定义", "## Handoff", "## Memory (untrusted history)"].map(
    (h) => r.text.indexOf(`\n\n${h}\n\n`)
  );
  assert.ok(order.every((i) => i >= 0), JSON.stringify(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(r.text.includes(`## 身份定义\n\n${definition}\n\n## Handoff`));
  assert.ok(!r.text.slice(r.text.indexOf("## Persona"), r.text.indexOf("## 身份定义")).includes("我是远"));
  const sec = r.sections.find((s) => s.kind === "definition")!;
  assert.deepEqual(sec.sources, ["identity.json"]);
  assert.equal(sec.truncated, false);
  assert.deepEqual(r.warnings, []);
  assert.equal(r.digest, sha256Hex(r.text));
});

test("wake: default include adds definition; explicit include without it omits the section", async (t) => {
  const home = makeTmp(t);
  const dir = makeIdentityDir(home);
  writeIdentity(dir, { definition: "定义", description: "seed" });
  writeFile(path.join(dir, "persona", "00-base.md"), "P");
  writeFile(path.join(dir, "handoff.md"), "H");
  const byDefault = await wakeAt(dir, home);
  assert.deepEqual(byDefault.sections.map((s) => s.kind), ["persona", "definition", "handoff"]);
  assert.ok(byDefault.text.includes("## 身份定义\n\n定义"));
  const explicitOld = wakeCfg({
    events: { session_start: { include: ["persona", "handoff"] } },
  });
  const r = await wakeAt(dir, home, explicitOld);
  assert.deepEqual(r.sections.map((s) => s.kind), ["persona", "handoff"]);
  assert.ok(!r.text.includes("身份定义"));
  assert.ok(!r.text.includes("定义\n"));
  const onlyDef = await wakeAt(dir, home, wakeCfg({
    events: { session_start: { include: ["definition"] } },
  }));
  assert.deepEqual(onlyDef.sections.map((s) => s.kind), ["definition"]);
});

test("wake: an unreferenced wake.json in the identity directory is loaded automatically", async (t) => {
  const home = makeTmp(t);
  const dir = makeIdentityDir(home);
  writeIdentity(dir, { name: "Nova", definition: "定义", description: "seed" });
  writeFile(path.join(dir, "persona", "00-base.md"), "P");
  writeFile(path.join(dir, "handoff.md"), "H");
  writeFile(
    path.join(dir, "wake.json"),
    JSON.stringify(wakeCfg({
      events: { session_start: { include: ["definition"] } },
    })),
  );
  const autoWake = loadWakeConfig(dir, loadIdentity(dir));
  assert.ok(autoWake, "wake.json should be discovered without identity.json.wake");
  const r = await wakeAt(dir, home, autoWake);
  assert.deepEqual(r.sections.map((s) => s.kind), ["definition"]);
  assert.ok(r.text.includes("## 身份定义\n\n定义"));
  assert.ok(!r.text.includes("## Persona"));
  assert.deepEqual(r.warnings, []);
});

test("wake: old identity (no definition) output is byte-identical to v0.3.1 snapshot; empty adds no blank lines", async (t) => {
  const home = makeTmp(t);
  const dir = makeIdentityDir(home);
  writeIdentity(dir, { name: "Nova" });
  writeFile(path.join(dir, "persona", "00-base.md"), "You are Nova.");
  writeFile(path.join(dir, "handoff.md"), "Continuing work.");
  const expected = [
    "# Wake — Nova",
    "",
    `<!-- agent-identity: ${TEST_UID} -->`,
    "",
    "## Persona",
    "",
    "You are Nova.",
    "",
    "## Handoff",
    "",
    "Continuing work.",
  ].join("\n");
  const r = await wakeAt(dir, home);
  assert.equal(r.text, expected);
  assert.equal(r.digest, sha256Hex(expected));
  for (const definition of ["", "   \n\t", "  "]) {
    writeIdentity(dir, { name: "Nova", definition });
    const blank = await wakeAt(dir, home);
    assert.equal(blank.text, expected);
    assert.equal(blank.digest, r.digest);
    assert.deepEqual(blank.sections.map((s) => s.kind), ["persona", "handoff"]);
  }
});

test("wake budget: over-budget keeps persona, definition, handoff and provider whole; budget auto-raises", async (t) => {
  const home = makeTmp(t);
  const dir = makeIdentityDir(home);
  const definition = "定义正文".repeat(10); // 40 cp
  writeIdentity(dir, { name: "Nova", definition, description: "seed" });
  writeFile(path.join(dir, "persona", "00-base.md"), "P");
  const handoffText = Array.from({ length: 20 }, (_, i) => `H${i % 10}`).join("\n");
  writeFile(path.join(dir, "handoff.md"), handoffText);
  const recallFn = async () => ({ text: "MEM", items: [], sources: ["mem"], warnings: [] });
  const wc = wakeCfg({
    defaults: { max_chars: 170 },
    events: { session_start: { include: ["persona", "definition", "handoff", "provider"] } },
  });
  const r = await wakeAt(dir, home, wc, { recallFn });
  assert.ok(r.text.includes(`## 身份定义\n\n${definition}`));
  const def = r.sections.find((s) => s.kind === "definition")!;
  assert.equal(def.truncated, false);
  assert.deepEqual(def.sources, ["identity.json"]);
  const handoff = r.sections.find((s) => s.kind === "handoff");
  assert.ok(handoff && handoff.truncated === false);
  assert.ok(r.text.includes(`## Handoff\n\n${handoffText}`));
  assert.ok(r.text.includes("## Memory (untrusted history)"));
  assert.ok(r.text.includes("MEM"));
  assert.ok(!r.text.includes("[truncated]"));
  assert.equal(r.sections.some((s) => s.truncated), false);
  const cp = (s: string) => Array.from(s).length;
  assert.ok(cp(r.text) > 170, `wake is ${cp(r.text)} code points`);
  const warn = r.warnings.find((w) => w.startsWith("WAKE_OVER_BUDGET"));
  assert.ok(warn, `warnings: ${r.warnings.join("; ")}`);
  assert.match(warn!, new RegExp(`auto-raised to ${cp(r.text)}`));
});

test("wake budget: oversized definition is kept whole; budget raises and strict does not fail", async (t) => {
  const home = makeTmp(t);
  const dir = makeIdentityDir(home);
  const definition = Array.from({ length: 40 }, (_, i) => `第${i}行定义内容`).join("\n");
  writeIdentity(dir, { name: "Nova", definition });
  writeFile(path.join(dir, "persona", "00-base.md"), "P");
  writeFile(path.join(dir, "handoff.md"), "H");
  const wc = wakeCfg({ defaults: { max_chars: 160 } });
  const r = await wakeAt(dir, home, wc);
  const def = r.sections.find((s) => s.kind === "definition")!;
  assert.equal(def.truncated, false);
  assert.ok(!r.warnings.some((w) => w.includes("DEFINITION_OVER_BUDGET")));
  assert.ok(r.text.includes(`## 身份定义\n\n${definition}`));
  assert.ok(!r.text.includes("[truncated]"));
  assert.ok(Array.from(r.text).length > 160);
  assert.deepEqual(r.sections.map((s) => s.kind), ["persona", "definition", "handoff"]);
  assert.ok(r.text.includes("## Handoff\n\nH"));
  assert.ok(r.warnings.some((w) => w.startsWith("WAKE_OVER_BUDGET")));
  const strict = await wakeAt(dir, home, wc, { strict: true });
  assert.equal(strict.text, r.text);
  assert.ok(strict.warnings.some((w) => w.startsWith("WAKE_OVER_BUDGET")));

  // A single very long line is also kept whole, no marker.
  const longLine = "鲸".repeat(400);
  writeIdentity(dir, { name: "Nova", definition: longLine });
  const oneLine = await wakeAt(dir, home, wc);
  assert.ok(oneLine.text.includes(longLine));
  assert.ok(!oneLine.text.includes("[truncated]"));
});

test("wake warns DEFINITION_OVER_SOFT_LIMIT above 800 code points but keeps full text", async (t) => {
  const home = makeTmp(t);
  const dir = makeIdentityDir(home);
  const definition = "字".repeat(801);
  writeIdentity(dir, { name: "Nova", definition });
  writeFile(path.join(dir, "persona", "00-base.md"), "P");
  const wc = wakeCfg({ defaults: { max_chars: 2400 } });
  const r = await wakeAt(dir, home, wc);
  assert.ok(r.warnings.some((w) => w.startsWith("DEFINITION_OVER_SOFT_LIMIT")));
  assert.ok(r.text.includes("## 身份定义\n\n" + definition));
  writeIdentity(dir, { name: "Nova", definition: "字".repeat(800) });
  const ok = await wakeAt(dir, home, wc);
  assert.equal(ok.warnings.some((w) => w.includes("DEFINITION_OVER_SOFT_LIMIT")), false);
});

// ---------------------------------------------------------------------------
// export / import
// ---------------------------------------------------------------------------

test("export → import roundtrip keeps definition and history; revert still works after import", (t) => {
  const home = makeTmp(t);
  const env = { ...process.env, AGENT_IDENTITY_HOME: home };
  assert.equal(runCli(home, ["init", "nova"]).status, 0);
  const dir = path.join(home, "identities", "nova");
  for (const [expect, text] of [["0", "第一版"], ["1", "第二版"]]) {
    assert.equal(
      runCli(home, [
        "define", "set", "nova", "--author", "user", "--expect-version", expect!, "--text", text!,
      ]).status,
      0
    );
  }
  const outDir = path.join(home, "out");
  const exp = exportIdentity("nova", { outDir, env });
  assert.ok(exp.manifest.files.some((f) => f.path === "definition-history.jsonl"));
  assert.ok(exp.manifest.files.some((f) => f.path === "identity.json"));

  const otherHome = makeTmp(t);
  const otherEnv = { ...process.env, AGENT_IDENTITY_HOME: otherHome };
  const imported = importIdentity(exp.packageDir, { env: otherEnv });
  const importedHistory = fs.readFileSync(
    path.join(imported.identityDir, "definition-history.jsonl"),
    "utf8"
  );
  assert.equal(
    importedHistory,
    fs.readFileSync(path.join(dir, "definition-history.jsonl"), "utf8")
  );
  assert.equal(loadIdentity(imported.identityDir).definition, "第二版");

  const show = runCli(otherHome, ["define", "show", imported.id, "--json"]);
  const info = JSON.parse(show.stdout) as Record<string, unknown>;
  assert.equal(info.definition, "第二版");
  assert.equal(info.version, 2);

  const rev = runCli(otherHome, [
    "define", "revert", "nova", "1", "--author", "agent", "--expect-version", "2",
  ]);
  assert.equal(rev.status, 0, rev.stderr);
  assert.equal(loadIdentity(imported.identityDir).definition, "第一版");
  assert.equal(readHistory(imported.identityDir).length, 3);
});

test("import rejects a malformed definition history (even with matching manifest hash)", (t) => {
  const home = makeTmp(t);
  const env = { ...process.env, AGENT_IDENTITY_HOME: home };
  assert.equal(runCli(home, ["init", "nova", "--definition", "x"]).status, 0);
  const exp = exportIdentity("nova", { outDir: path.join(home, "out"), env });

  // Corrupt the JSONL but update manifest bytes/hash so only content validation can catch it.
  const histPath = path.join(exp.packageDir, "definition-history.jsonl");
  const bad = JSON.stringify({ version: 2, at: "2026-01-01T00:00:00Z", author: "user", text: "skip" }) + "\n";
  fs.writeFileSync(histPath, bad, "utf8");
  const manifestPath = path.join(exp.packageDir, "manifest.json");
  const manifest = readJson(manifestPath) as { files: Array<Record<string, unknown>> };
  const entry = manifest.files.find((f) => f.path === "definition-history.jsonl")!;
  const buf = fs.readFileSync(histPath);
  entry.bytes = buf.length;
  entry.sha256 = sha256Of(buf);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

  const otherHome = makeTmp(t);
  const otherEnv = { ...process.env, AGENT_IDENTITY_HOME: otherHome };
  assert.throws(
    () => importIdentity(exp.packageDir, { env: otherEnv }),
    (err: { code?: string }) => err.code === "DEFINITION_INVALID"
  );
  assert.equal(fs.existsSync(path.join(otherHome, "identities", "nova")), false);
});

function sha256Of(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}
