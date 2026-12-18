import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AgentIdentityError } from "../src/errors.js";
import {
  exportIdentity,
  isSafeRelativePath,
  readIdentityJson,
  resolveIdentityDir
} from "../src/export.js";

const UID = "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d11";
const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), "ai-export-"));
  mkdirSync(join(home, "identities"), { recursive: true });
  return home;
}

function buildIdentity(home: string, slug: string, overrides: Record<string, unknown> = {}): string {
  const dir = join(home, "identities", slug);
  mkdirSync(dir, { recursive: true });
  const id: Record<string, unknown> = {
    schema: 1,
    uid: UID,
    id: slug,
    name: "Nova",
    description: "test identity",
    created_at: "2026-12-15T12:00:00.000Z",
    ...overrides
  };
  writeFileSync(join(dir, "identity.json"), JSON.stringify(id, null, 2) + "\n");
  mkdirSync(join(dir, "persona"), { recursive: true });
  writeFileSync(join(dir, "persona", "00-base.md"), "base persona\n");
  writeFileSync(join(dir, "persona", "10-tone.md"), "tone\n");
  writeFileSync(join(dir, "handoff.md"), "handoff content\n");
  writeFileSync(join(dir, "wake.json"), JSON.stringify({ schema: 1 }) + "\n");
  writeFileSync(
    join(dir, "providers.json"),
    JSON.stringify({ schema: 1, providers: { local: { type: "local", data_dir: "memory", trusted: true } } }) + "\n"
  );
  // Excluded namespaces that must never travel.
  mkdirSync(join(dir, "memory"), { recursive: true });
  writeFileSync(join(dir, "memory", "local-memory.jsonl"), '{"text":"hi"}\n');
  mkdirSync(join(dir, "state"), { recursive: true });
  writeFileSync(join(dir, "state", "session.json"), "{}");
  return dir;
}

function trySymlink(target: string, path: string): boolean {
  try {
    symlinkSync(target, path);
    return true;
  } catch {
    return false;
  }
}

test("isSafeRelativePath 拒绝绝对路径 / 穿越 / 盘符", () => {
  assert.equal(isSafeRelativePath("identity.json"), true);
  assert.equal(isSafeRelativePath("persona/00-base.md"), true);
  assert.equal(isSafeRelativePath("/etc/passwd"), false);
  assert.equal(isSafeRelativePath("C:\\Windows\\x"), false);
  assert.equal(isSafeRelativePath("../evil"), false);
  assert.equal(isSafeRelativePath("a/../../evil"), false);
  assert.equal(isSafeRelativePath("persona\\..\\..\\x"), false);
  assert.equal(isSafeRelativePath(""), false);
  assert.equal(isSafeRelativePath("."), false);
  assert.equal(isSafeRelativePath("./x"), true);
});

test("按 slug 与按路径都能解析身份目录", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = buildIdentity(home, "nova");
  const env = { AGENT_IDENTITY_HOME: home };
  assert.equal(resolveIdentityDir("nova", env), dir);
  assert.equal(resolveIdentityDir(dir, env), dir);
  assert.equal(readIdentityJson(dir).uid, UID);
});

test("导出包含允许文件，排除 memory/state", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "nova");
  const out = join(home, "out");
  mkdirSync(out, { recursive: true });
  const result = exportIdentity("nova", { outDir: out, env: { AGENT_IDENTITY_HOME: home } });

  const paths = result.manifest.files.map((f) => f.path).sort();
  assert.deepEqual(paths, [
    "handoff.md",
    "identity.json",
    "persona/00-base.md",
    "persona/10-tone.md",
    "providers.json",
    "wake.json"
  ]);
  assert.ok(!paths.some((p) => p.startsWith("memory/") || p.startsWith("state/")));
  assert.equal(result.manifest.identity_uid, UID);
  assert.equal(result.manifest.identity_id, "nova");
  assert.equal(result.manifest.schema, 1);
});

test("导出 manifest 的 sha256 与 bytes 与实际文件一致", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "nova");
  const out = join(home, "out");
  const result = exportIdentity("nova", { outDir: out, env: { AGENT_IDENTITY_HOME: home } });
  for (const f of result.manifest.files) {
    const buf = readFileSync(join(result.packageDir, f.path));
    const sha256 = createHash("sha256").update(buf).digest("hex");
    assert.equal(f.sha256, sha256, `sha256 mismatch for ${f.path}`);
    assert.equal(f.bytes, buf.length, `bytes mismatch for ${f.path}`);
  }
});

test("persona 内符号链接被拒绝", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = buildIdentity(home, "nova");
  const ok = trySymlink(join(dir, "identity.json"), join(dir, "persona", "99-link.md"));
  if (!ok) {
    t.skip("无法创建符号链接（权限受限）");
    return;
  }
  assert.throws(
    () => exportIdentity("nova", { env: { AGENT_IDENTITY_HOME: home } }),
    (err: unknown) => err instanceof AgentIdentityError && err.code === "PATH_OUTSIDE_IDENTITY"
  );
});

test("identity.json 引用绝对路径被拒绝", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "nova", { handoff: "/etc/passwd" });
  assert.throws(
    () => exportIdentity("nova", { env: { AGENT_IDENTITY_HOME: home } }),
    (err: unknown) => err instanceof AgentIdentityError && err.code === "PATH_OUTSIDE_IDENTITY"
  );
});

test("identity.json 引用 .. 穿越被拒绝", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "nova", { handoff: "../outside.md" });
  assert.throws(
    () => exportIdentity("nova", { env: { AGENT_IDENTITY_HOME: home } }),
    (err: unknown) => err instanceof AgentIdentityError && err.code === "PATH_OUTSIDE_IDENTITY"
  );
});

test("identity.json 引用 memory 命名空间被拒绝", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "nova", { handoff: "memory/secret.md" });
  assert.throws(
    () => exportIdentity("nova", { env: { AGENT_IDENTITY_HOME: home } }),
    (err: unknown) => err instanceof AgentIdentityError && err.code === "PATH_OUTSIDE_IDENTITY"
  );
});

test("非法 slug 被拒绝（避免目录名注入）", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "nova", { id: "../evil" });
  assert.throws(
    () => exportIdentity("nova", { env: { AGENT_IDENTITY_HOME: home } }),
    (err: unknown) => err instanceof AgentIdentityError && err.code === "SCHEMA_INVALID"
  );
});

test("导出的包目录确实包含全部文件", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "nova");
  const out = join(home, "out");
  const result = exportIdentity("nova", { outDir: out, env: { AGENT_IDENTITY_HOME: home } });
  for (const f of result.manifest.files) {
    assert.ok(existsSync(join(result.packageDir, f.path)), `missing ${f.path}`);
  }
  assert.ok(existsSync(join(result.packageDir, "manifest.json")));
  assert.ok(!existsSync(join(result.packageDir, "memory")));
  assert.ok(!existsSync(join(result.packageDir, "state")));
});

test("导出包含 versioned soul（active.json/history.jsonl）与 legacy soul/*.md，排除 .lock/.tmp", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = buildIdentity(home, "nova");
  mkdirSync(join(dir, "soul"), { recursive: true });
  const entry = {
    id: "c1",
    text: "回答先给结论",
    added_at: "2026-12-18T12:00:00.000Z",
    source: "candidate",
  };
  writeFileSync(
    join(dir, "soul", "active.json"),
    JSON.stringify({ schema: 1, version: 1, at: "2026-12-18T12:00:00.000Z", entries: [entry] }, null, 2) + "\n"
  );
  writeFileSync(
    join(dir, "soul", "history.jsonl"),
    JSON.stringify({ schema: 1, version: 1, at: "2026-12-18T12:00:00.000Z", entries: [entry], action: "accept", author: "user" }) + "\n"
  );
  writeFileSync(
    join(dir, "soul", "legacy-old.md"),
    "<!-- candidate legacy-old | accepted at 2026-12-18T11:00:00.000Z | evidence: 1 quotes (transcript) -->\n旧原则\n"
  );
  // 不该入包
  writeFileSync(join(dir, "soul", ".lock"), "x");
  writeFileSync(join(dir, "soul", "active.json.12345abcd.tmp"), "x");

  const out = join(home, "out");
  mkdirSync(out, { recursive: true });
  const result = exportIdentity("nova", { outDir: out, env: { AGENT_IDENTITY_HOME: home } });
  const paths = result.manifest.files.map((f) => f.path).sort();
  assert.ok(paths.includes("soul/active.json"));
  assert.ok(paths.includes("soul/history.jsonl"));
  assert.ok(paths.includes("soul/legacy-old.md"));
  assert.ok(!paths.some((p) => p.endsWith(".lock") || p.endsWith(".tmp")));
});

test("providers.json 不是合法 JSON → 导出失败且不留半成品", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = buildIdentity(home, "nova");
  writeFileSync(join(dir, "providers.json"), "{ not valid json\n");
  const out = join(home, "out");
  mkdirSync(out, { recursive: true });

  assert.throws(
    () => exportIdentity("nova", { outDir: out, env: { AGENT_IDENTITY_HOME: home } }),
    (err: unknown) => err instanceof AgentIdentityError && err.code === "SCHEMA_INVALID"
  );
  assert.ok(!existsSync(join(out, "nova-identity")), "坏 providers.json 不得产生导出包");
});

test("providers 非对象 → 导出失败", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = buildIdentity(home, "nova");
  writeFileSync(
    join(dir, "providers.json"),
    JSON.stringify({ schema: 1, providers: ["not", "an", "object"] }) + "\n"
  );

  assert.throws(
    () => exportIdentity("nova", { env: { AGENT_IDENTITY_HOME: home } }),
    (err: unknown) => err instanceof AgentIdentityError && err.code === "SCHEMA_INVALID"
  );
});

test("CLI export: 坏 providers.json 退出非 0 且不产生导出包", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "nova");
  writeFileSync(join(home, "identities", "nova", "providers.json"), "{ broken\n");

  const res = spawnSync(
    process.execPath,
    [CLI, "export", "nova", "--out", join(home, "out")],
    { encoding: "utf8", env: { ...process.env, AGENT_IDENTITY_HOME: home } }
  );
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /SCHEMA_INVALID/);
  assert.ok(!existsSync(join(home, "out", "nova-identity")));
});
