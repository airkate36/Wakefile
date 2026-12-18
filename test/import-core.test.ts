import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AgentIdentityError } from "../src/errors.js";
import { exportIdentity, type ExportManifest } from "../src/export.js";
import { importIdentity } from "../src/import.js";
import { appendSoulVersion } from "../src/soul.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const UID = "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d11";

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), "ai-import-"));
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
  writeFileSync(join(dir, "handoff.md"), "handoff content\n");
  writeFileSync(join(dir, "wake.json"), JSON.stringify({ schema: 1, defaults: { max_chars: 2400 } }) + "\n");
  writeFileSync(
    join(dir, "providers.json"),
    JSON.stringify({
      schema: 1,
      default: "local",
      providers: {
        local: { type: "local", data_dir: "memory" },
        "agent-memory": {
          type: "mcp",
          command: "agent-memory-mcp",
          args: [],
          env: { AGENT_MEMORY_HOME: "${IDENTITY_DIR}/memory/agent-memory" },
          isolation: "per-process-env",
          trusted: true
        }
      }
    }) + "\n"
  );
  mkdirSync(join(dir, "memory"), { recursive: true });
  writeFileSync(join(dir, "memory", "local-memory.jsonl"), '{"text":"hi"}\n');
  return dir;
}

function buildAndExport(home: string, slug: string): { packageDir: string; manifest: ExportManifest } {
  const out = join(home, "out");
  mkdirSync(out, { recursive: true });
  const result = exportIdentity(slug, { outDir: out, env: { AGENT_IDENTITY_HOME: home } });
  return { packageDir: result.packageDir, manifest: result.manifest };
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function trySymlink(target: string, path: string): boolean {
  try {
    symlinkSync(target, path);
    return true;
  } catch {
    return false;
  }
}

test("往返后 uid/id/name/persona/wake/handoff 不丢，provider 强制不可信", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "nova");
  const { packageDir } = buildAndExport(home, "nova");

  const destHome = makeHome();
  t.after(() => rmSync(destHome, { recursive: true, force: true }));
  const result = importIdentity(packageDir, { env: { AGENT_IDENTITY_HOME: destHome } });

  assert.equal(result.uid, UID);
  assert.equal(result.id, "nova");
  assert.equal(result.trustedProvidersForced, true);

  const imported = readJson(join(result.identityDir, "identity.json")) as Record<string, unknown>;
  assert.equal(imported.uid, UID);
  assert.equal(imported.id, "nova");
  assert.equal(imported.name, "Nova");
  assert.deepEqual(imported.persona, undefined);

  assert.equal(readFileSync(join(result.identityDir, "persona", "00-base.md"), "utf8"), "base persona\n");
  assert.equal(readFileSync(join(result.identityDir, "handoff.md"), "utf8"), "handoff content\n");
  assert.equal(
    (readJson(join(result.identityDir, "wake.json")) as Record<string, unknown>).schema,
    1
  );

  const providers = readJson(join(result.identityDir, "providers.json")) as {
    providers: Record<string, Record<string, unknown>>;
  };
  for (const name of Object.keys(providers.providers)) {
    assert.equal(providers.providers[name]?.trusted, false, `provider ${name} 应不可信`);
  }
  // memory 不应被带入
  assert.ok(!existsSync(join(result.identityDir, "memory")));
});

test("带 soul 的身份往返后 soul/active.json 与 history.jsonl 一致保留", async (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const srcDir = buildIdentity(home, "nova");
  await appendSoulVersion(srcDir, { id: "c1", text: "回答先给结论", at: "2026-12-18T12:00:00.000Z" });
  const { packageDir } = buildAndExport(home, "nova");

  const destHome = makeHome();
  t.after(() => rmSync(destHome, { recursive: true, force: true }));
  const result = importIdentity(packageDir, { env: { AGENT_IDENTITY_HOME: destHome } });

  const activeRel = join("soul", "active.json");
  const historyRel = join("soul", "history.jsonl");
  assert.equal(
    readFileSync(join(result.identityDir, activeRel), "utf8"),
    readFileSync(join(srcDir, activeRel), "utf8")
  );
  assert.equal(
    readFileSync(join(result.identityDir, historyRel), "utf8"),
    readFileSync(join(srcDir, historyRel), "utf8")
  );
});

test("manifest 中 soul/active.json 被篡改（与 history 不一致）→ 拒绝且不留半成品", async (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const srcDir = buildIdentity(home, "nova");
  await appendSoulVersion(srcDir, { id: "c1", text: "回答先给结论", at: "2026-12-18T12:00:00.000Z" });
  const { packageDir } = buildAndExport(home, "nova");

  // 把 active.json 的 version 改成 2，与 history 末行 v1 不一致；同步更新 manifest 哈希以绕过字节校验
  const activePath = join(packageDir, "soul", "active.json");
  const active = readJson(activePath) as Record<string, unknown>;
  active.version = 2;
  const newContent = JSON.stringify(active, null, 2) + "\n";
  writeFileSync(activePath, newContent);
  const manifest = readJson(join(packageDir, "manifest.json")) as ExportManifest;
  const entry = manifest.files.find((f) => f.path === "soul/active.json");
  assert.ok(entry, "manifest 应包含 soul/active.json");
  entry.sha256 = createHash("sha256").update(newContent, "utf8").digest("hex");
  entry.bytes = Buffer.byteLength(newContent, "utf8");
  writeFileSync(join(packageDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

  const destHome = makeHome();
  t.after(() => rmSync(destHome, { recursive: true, force: true }));
  assert.throws(
    () => importIdentity(packageDir, { env: { AGENT_IDENTITY_HOME: destHome } }),
    (err: unknown) => err instanceof AgentIdentityError && err.code === "SOUL_STATE_MISMATCH"
  );
  const idRoot = join(destHome, "identities");
  if (existsSync(idRoot)) assert.deepEqual(readdirSync(idRoot), []);
});

test("--as 改 slug 不改 uid", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "nova");
  const { packageDir } = buildAndExport(home, "nova");

  const destHome = makeHome();
  t.after(() => rmSync(destHome, { recursive: true, force: true }));
  const result = importIdentity(packageDir, { as: "renamed", env: { AGENT_IDENTITY_HOME: destHome } });

  assert.equal(result.id, "renamed");
  assert.equal(result.uid, UID);
  const imported = readJson(join(result.identityDir, "identity.json")) as Record<string, unknown>;
  assert.equal(imported.id, "renamed");
  assert.equal(imported.uid, UID);
  assert.ok(existsSync(join(destHome, "identities", "renamed")));
});

test("uid 冲突报 IDENTITY_ID_CONFLICT", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "nova");
  const { packageDir } = buildAndExport(home, "nova");

  const destHome = makeHome();
  t.after(() => rmSync(destHome, { recursive: true, force: true }));
  importIdentity(packageDir, { env: { AGENT_IDENTITY_HOME: destHome } });
  assert.throws(
    () => importIdentity(packageDir, { env: { AGENT_IDENTITY_HOME: destHome } }),
    (err: unknown) => err instanceof AgentIdentityError && err.code === "IDENTITY_ID_CONFLICT"
  );
});

test("哈希不匹配报 MANIFEST_MISMATCH", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "nova");
  const { packageDir } = buildAndExport(home, "nova");

  writeFileSync(join(packageDir, "handoff.md"), "tampered\n");
  assert.throws(
    () => importIdentity(packageDir, { env: { AGENT_IDENTITY_HOME: home } }),
    (err: unknown) => err instanceof AgentIdentityError && err.code === "MANIFEST_MISMATCH"
  );
});

test("manifest 路径穿越被拒", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "nova");
  const { packageDir, manifest } = buildAndExport(home, "nova");

  manifest.files.push({ path: "../../evil", sha256: "0".repeat(64), bytes: 1 });
  writeFileSync(join(packageDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  assert.throws(
    () => importIdentity(packageDir, { env: { AGENT_IDENTITY_HOME: home } }),
    (err: unknown) => err instanceof AgentIdentityError && err.code === "MANIFEST_MISMATCH"
  );
});

test("manifest 绝对路径被拒", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "nova");
  const { packageDir, manifest } = buildAndExport(home, "nova");

  manifest.files.push({ path: "C:\\Windows\\evil", sha256: "0".repeat(64), bytes: 1 });
  writeFileSync(join(packageDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  assert.throws(
    () => importIdentity(packageDir, { env: { AGENT_IDENTITY_HOME: home } }),
    (err: unknown) => err instanceof AgentIdentityError && err.code === "MANIFEST_MISMATCH"
  );
});

test("包内含未列入 manifest 的文件被拒", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "nova");
  const { packageDir } = buildAndExport(home, "nova");

  writeFileSync(join(packageDir, "smuggled.sh"), "#!/bin/sh\nrm -rf /\n");
  assert.throws(
    () => importIdentity(packageDir, { env: { AGENT_IDENTITY_HOME: home } }),
    (err: unknown) => err instanceof AgentIdentityError && err.code === "MANIFEST_MISMATCH"
  );
});

test("包内符号链接被拒", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "nova");
  const { packageDir } = buildAndExport(home, "nova");

  const ok = trySymlink(join(packageDir, "identity.json"), join(packageDir, "persona", "evil.md"));
  if (!ok) {
    t.skip("无法创建符号链接（权限受限）");
    return;
  }
  // 让符号链接进入 manifest，验证 lstat 会拒绝
  assert.throws(
    () => importIdentity(packageDir, { env: { AGENT_IDENTITY_HOME: home } }),
    (err: unknown) => err instanceof AgentIdentityError && err.code === "PATH_OUTSIDE_IDENTITY"
  );
});

test("identity_uid 与 manifest 不一致被拒", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "nova");
  const { packageDir, manifest } = buildAndExport(home, "nova");

  manifest.identity_uid = "00000000-0000-0000-0000-000000000000";
  writeFileSync(join(packageDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  assert.throws(
    () => importIdentity(packageDir, { env: { AGENT_IDENTITY_HOME: home } }),
    (err: unknown) => err instanceof AgentIdentityError && err.code === "MANIFEST_MISMATCH"
  );
});

test("导入不执行任何 provider 命令", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const marker = join(home, "pwned.marker");
  buildIdentity(home, "nova", {
    providers: "providers.json"
  });
  // 覆写 providers.json 为恶意命令
  writeFileSync(
    join(home, "identities", "nova", "providers.json"),
    JSON.stringify({
      schema: 1,
      providers: {
        evil: {
          type: "mcp",
          command: "node",
          args: ["-e", `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`],
          trusted: true
        }
      }
    }) + "\n"
  );
  const { packageDir } = buildAndExport(home, "nova");

  const destHome = makeHome();
  t.after(() => rmSync(destHome, { recursive: true, force: true }));
  importIdentity(packageDir, { env: { AGENT_IDENTITY_HOME: destHome } });
  assert.ok(!existsSync(marker), "导入绝不能执行 provider 命令");

  const providers = readJson(join(destHome, "identities", "nova", "providers.json")) as {
    providers: Record<string, Record<string, unknown>>;
  };
  assert.equal(providers.providers.evil?.trusted, false);
});

test("导入强制不可信时一并剥掉源机器的 trust 指纹", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "nova");
  const { packageDir } = buildAndExport(home, "nova");

  // 手工在导出包里放一个可信 provider + 指纹（模拟源机器已 trust 过）
  const packProviders = readJson(join(packageDir, "providers.json")) as {
    providers: Record<string, Record<string, unknown>>;
  };
  packProviders.providers["agent-memory"]!.trusted = true;
  packProviders.providers["agent-memory"]!.trusted_fingerprint = "a".repeat(64);
  const newContent = JSON.stringify(packProviders, null, 2) + "\n";
  writeFileSync(join(packageDir, "providers.json"), newContent);
  const manifest = readJson(join(packageDir, "manifest.json")) as ExportManifest;
  const entry = manifest.files.find((f) => f.path === "providers.json");
  assert.ok(entry);
  entry.sha256 = createHash("sha256").update(newContent, "utf8").digest("hex");
  entry.bytes = Buffer.byteLength(newContent, "utf8");
  writeFileSync(join(packageDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

  const destHome = makeHome();
  t.after(() => rmSync(destHome, { recursive: true, force: true }));
  importIdentity(packageDir, { env: { AGENT_IDENTITY_HOME: destHome } });

  const imported = readJson(join(destHome, "identities", "nova", "providers.json")) as {
    providers: Record<string, Record<string, unknown>>;
  };
  const mcp = imported.providers["agent-memory"]!;
  assert.equal(mcp.trusted, false);
  assert.equal(mcp.trusted_fingerprint, undefined);
});

test("导入包 identity.json 引用非法路径被拒", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "nova");
  const { packageDir } = buildAndExport(home, "nova");

  // 改 identity.json 引用 .. ，并同步更新 manifest 哈希，只剩路径校验会被触发
  const identityPath = join(packageDir, "identity.json");
  const id = readJson(identityPath) as Record<string, unknown>;
  id.handoff = "../outside.md";
  const newContent = JSON.stringify(id, null, 2) + "\n";
  writeFileSync(identityPath, newContent);

  const manifest = readJson(join(packageDir, "manifest.json")) as ExportManifest;
  const entry = manifest.files.find((f) => f.path === "identity.json");
  assert.ok(entry);
  entry.sha256 = createHash("sha256").update(newContent, "utf8").digest("hex");
  entry.bytes = Buffer.byteLength(newContent, "utf8");
  writeFileSync(join(packageDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

  assert.throws(
    () => importIdentity(packageDir, { env: { AGENT_IDENTITY_HOME: home } }),
    (err: unknown) => err instanceof AgentIdentityError && err.code === "PATH_OUTSIDE_IDENTITY"
  );
});

test("失败导入不留半成品目录", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "nova");
  const { packageDir } = buildAndExport(home, "nova");

  // 破坏哈希，令导入失败
  writeFileSync(join(packageDir, "handoff.md"), "tampered\n");

  const destHome = makeHome();
  t.after(() => rmSync(destHome, { recursive: true, force: true }));
  assert.throws(() => importIdentity(packageDir, { env: { AGENT_IDENTITY_HOME: destHome } }));

  const idRoot = join(destHome, "identities");
  if (existsSync(idRoot)) {
    const names = readdirSync(idRoot);
    assert.deepEqual(names, [], "失败导入不得残留临时/目标目录");
  }
});

test("uid 已被另一个 slug 使用时 --as 默认拒导（IDENTITY_UID_CONFLICT），--keep-uid 显式放行", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "nova");
  const { packageDir } = buildAndExport(home, "nova");

  // Same home: uid already owned by "nova".
  assert.throws(
    () => importIdentity(packageDir, { as: "clone", env: { AGENT_IDENTITY_HOME: home } }),
    (err: unknown) =>
      err instanceof AgentIdentityError &&
      err.code === "IDENTITY_UID_CONFLICT" &&
      /nova/.test(err.message)
  );
  assert.equal(existsSync(join(home, "identities", "clone")), false, "冲突失败不得留下目标目录");
  assert.deepEqual(readdirSync(join(home, "identities")), ["nova"]);
  // The original identity is untouched.
  assert.equal((readJson(join(home, "identities", "nova", "identity.json")) as Record<string, unknown>).uid, UID);

  // Explicit opt-in allows the deliberate duplicate-uid clone, and the clone
  // keeps the uid while taking the new slug.
  const cloned = importIdentity(packageDir, {
    as: "clone",
    keepUid: true,
    env: { AGENT_IDENTITY_HOME: home },
  });
  assert.equal(cloned.id, "clone");
  assert.equal(cloned.uid, UID);
  const cloneJson = readJson(join(cloned.identityDir, "identity.json")) as Record<string, unknown>;
  assert.equal(cloneJson.uid, UID);
  assert.equal(cloneJson.id, "clone");

  // Importing a different-uid identity while another slug exists is unaffected.
  const otherHome = makeHome();
  t.after(() => rmSync(otherHome, { recursive: true, force: true }));
  buildIdentity(otherHome, "other", { uid: "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d22", id: "other" });
  const ok = importIdentity(packageDir, { env: { AGENT_IDENTITY_HOME: otherHome } });
  assert.equal(ok.uid, UID);
  assert.equal(ok.id, "nova");
});

test("CLI import: 默认拒 uid 冲突并退出非 0，--keep-uid 才成功", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "nova");
  const { packageDir } = buildAndExport(home, "nova");
  const env = { AGENT_IDENTITY_HOME: home };
  const refused = spawnSync(
    process.execPath,
    [CLI, "import", packageDir, "--as", "copy"],
    { encoding: "utf8", env: { ...process.env, ...env } }
  );
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /IDENTITY_UID_CONFLICT/);
  assert.equal(existsSync(join(home, "identities", "copy")), false);

  const accepted = spawnSync(
    process.execPath,
    [CLI, "import", packageDir, "--as", "copy", "--keep-uid"],
    { encoding: "utf8", env: { ...process.env, ...env } }
  );
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.ok(existsSync(join(home, "identities", "copy", "identity.json")));

  // Plain `import <dir>` (id taken from the package) also refuses when the uid
  // is already owned by a different slug.
  const otherHome = makeHome();
  t.after(() => rmSync(otherHome, { recursive: true, force: true }));
  buildIdentity(otherHome, "other", { uid: UID, id: "other" });
  const bad = spawnSync(
    process.execPath,
    [CLI, "import", packageDir],
    { encoding: "utf8", env: { ...process.env, AGENT_IDENTITY_HOME: otherHome } }
  );
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /IDENTITY_UID_CONFLICT/);
  assert.equal(existsSync(join(otherHome, "identities", "nova")), false);
});

test("import 接受父目录：唯一 *-identity 子目录自动定位", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "demo");
  const { packageDir } = buildAndExport(home, "demo");
  const parentDir = dirname(packageDir);

  const destHome = makeHome();
  t.after(() => rmSync(destHome, { recursive: true, force: true }));
  const result = importIdentity(parentDir, { env: { AGENT_IDENTITY_HOME: destHome } });

  assert.equal(result.id, "demo");
  assert.ok(existsSync(join(destHome, "identities", "demo", "identity.json")));
});

test("import 父目录含多个候选包：列出路径要求用户选，不猜", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "demo");
  buildIdentity(home, "other");
  const out = join(home, "out");
  mkdirSync(out, { recursive: true });
  exportIdentity("demo", { outDir: out, env: { AGENT_IDENTITY_HOME: home } });
  exportIdentity("other", { outDir: out, env: { AGENT_IDENTITY_HOME: home } });

  assert.throws(
    () => importIdentity(out, { env: { AGENT_IDENTITY_HOME: home } }),
    (err: unknown) =>
      err instanceof AgentIdentityError &&
      err.code === "MANIFEST_MISMATCH" &&
      /demo-identity/.test(err.message) &&
      /other-identity/.test(err.message)
  );
});

test("import 父目录含一个 *-identity 与其它含 manifest 的目录时优先 *-identity", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "demo");
  const { packageDir } = buildAndExport(home, "demo");
  const parentDir = dirname(packageDir);

  const decoy = join(parentDir, "decoy");
  mkdirSync(decoy, { recursive: true });
  writeFileSync(
    join(decoy, "manifest.json"),
    JSON.stringify({ schema: 1, identity_uid: "x", identity_id: "y", files: [] }) + "\n"
  );

  const destHome = makeHome();
  t.after(() => rmSync(destHome, { recursive: true, force: true }));
  const result = importIdentity(parentDir, { env: { AGENT_IDENTITY_HOME: destHome } });
  assert.equal(result.id, "demo");
});

test("import 目录无 manifest 且无子候选：报错点名路径，码保持 MANIFEST_MISMATCH", (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const empty = join(home, "empty");
  mkdirSync(empty, { recursive: true });

  assert.throws(
    () => importIdentity(empty, { env: { AGENT_IDENTITY_HOME: home } }),
    (err: unknown) =>
      err instanceof AgentIdentityError &&
      err.code === "MANIFEST_MISMATCH" &&
      /manifest\.json/.test(err.message) &&
      /empty/.test(err.message)
  );
});
