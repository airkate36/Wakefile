/**
 * S4 — `soul migrate` full-skip behaviour: when every legacy soul/*.md file
 * fails to parse, migrate must NOT create an empty v1 and the CLI must exit
 * non-zero with the required header format + skip reason.
 * Pure CLI tests: temp homes under tests/.tmp, no DSH / Client.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { LEGACY_SOUL_HEADER_FORMAT } from "../src/soul.js";
import { rmrf, writeFile, writeIdentity } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const REPO_ROOT = path.resolve(path.dirname(CLI), "..", "..");
const TMP_ROOT = path.join(REPO_ROOT, "tests", ".tmp");

function makeHome(t: { after: (fn: () => void) => void }): { home: string; dir: string } {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const home = fs.mkdtempSync(path.join(TMP_ROOT, "soulmig-"));
  t.after(() => rmrf(home));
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

test("S4 soul migrate：全部 legacy 文件无法解析 → 非零退出，stderr 含可抄头格式与跳过原因，且不落盘", (t) => {
  const { home, dir } = makeHome(t);
  writeFile(
    path.join(dir, "soul", "bad.md"),
    "# 只是一个普通标题\n正文\n"
  );

  const r = runCli(home, ["soul", "migrate", "nova"]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /^INVALID_ARGS:/);
  assert.ok(r.stderr.includes(LEGACY_SOUL_HEADER_FORMAT), r.stderr);
  assert.ok(r.stderr.includes("头部格式无法解析"), r.stderr);

  // 未创建空 v1
  assert.ok(!fs.existsSync(path.join(dir, "soul", "active.json")));
  assert.ok(!fs.existsSync(path.join(dir, "soul", "history.jsonl")));
});
