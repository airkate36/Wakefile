import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ensureBiliProtection, BILI_PROTECTED_PATTERNS } from "../src/dsh/bili-adapter.js";
import { makeTempDir, rmrf } from "./helpers.js";

test("bili adapter is a no-op when bili config is absent", async () => {
  const dir = makeTempDir("bili-adapter-");
  try {
    const result = await ensureBiliProtection({ configPath: path.join(dir, "missing.json"), reload: false });
    assert.equal(result.detected, false);
    assert.equal(result.changed, false);
  } finally {
    rmrf(dir);
  }
});

test("bili adapter merges both prefixes, preserves existing settings and writes a backup", async () => {
  const dir = makeTempDir("bili-adapter-");
  try {
    const configPath = path.join(dir, "billion-context.json");
    const before = {
      providers: { keep: true },
      compress: { protectedUserPatterns: ["existing", "<!-- wakefile:"], threshold: 0.4 },
    };
    fs.writeFileSync(configPath, JSON.stringify(before, null, 2));
    const result = await ensureBiliProtection({ configPath, reload: false });
    assert.equal(result.detected, true);
    assert.equal(result.changed, true);
    assert.ok(result.backupPath && fs.existsSync(result.backupPath));
    const after = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.equal(after.providers.keep, true);
    assert.equal(after.compress.threshold, 0.4);
    assert.deepEqual(after.compress.protectedUserPatterns, [
      "existing",
      "<!-- wakefile:",
      ...BILI_PROTECTED_PATTERNS.filter((p) => p !== "<!-- wakefile:"),
    ]);
    const backup = JSON.parse(fs.readFileSync(result.backupPath!, "utf8"));
    assert.deepEqual(backup.compress.protectedUserPatterns, ["existing", "<!-- wakefile:"]);
  } finally {
    rmrf(dir);
  }
});

test("bili adapter second call is idempotent and adds no second backup", async () => {
  const dir = makeTempDir("bili-adapter-");
  try {
    const configPath = path.join(dir, "billion-context.json");
    fs.writeFileSync(configPath, JSON.stringify({ compress: {} }));
    const first = await ensureBiliProtection({ configPath, reload: false });
    assert.equal(first.changed, true);
    const second = await ensureBiliProtection({ configPath, reload: false });
    assert.equal(second.changed, false);
    assert.equal(second.reason, "already protected");
    const backups = fs.readdirSync(dir).filter((n) => n.includes(".bak-wakefile-"));
    assert.equal(backups.length, 1);
  } finally {
    rmrf(dir);
  }
});

test("bili adapter leaves malformed configs untouched and never throws", async () => {
  const dir = makeTempDir("bili-adapter-");
  try {
    const badJson = path.join(dir, "bad.json");
    fs.writeFileSync(badJson, "{not json");
    const result = await ensureBiliProtection({ configPath: badJson, reload: false });
    assert.equal(result.detected, true);
    assert.equal(result.changed, false);
    assert.match(result.reason ?? "", /invalid bili config JSON/);
    assert.equal(fs.readFileSync(badJson, "utf8"), "{not json");

    const badShape = path.join(dir, "shape.json");
    fs.writeFileSync(badShape, JSON.stringify({ compress: { protectedUserPatterns: "nope" } }));
    const shapeResult = await ensureBiliProtection({ configPath: badShape, reload: false });
    assert.equal(shapeResult.changed, false);
    assert.match(shapeResult.reason ?? "", /not an array/);
  } finally {
    rmrf(dir);
  }
});
