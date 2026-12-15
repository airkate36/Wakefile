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
import { join } from "node:path";
import { AgentIdentityError } from "../src/errors.js";
import { exportIdentity, type ExportManifest } from "../src/export.js";
import { importIdentity } from "../src/import.js";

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
