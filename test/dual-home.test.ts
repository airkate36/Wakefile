import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  resolveHome,
  hasListableIdentities,
  listIdentitySlugs,
  detectDualHome,
} from "../src/config.js";
import { makeTempDir, rmrf } from "./helpers.js";

function makeIdentity(home: string, slug: string): void {
  const dir = path.join(home, "identities", slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "identity.json"), "{}\n", "utf8");
}

test("hasListableIdentities: false when identities dir missing", () => {
  const fake = makeTempDir();
  try {
    assert.equal(hasListableIdentities(fake), false);
  } finally {
    rmrf(fake);
  }
});

test("hasListableIdentities: false when identities dir empty", () => {
  const fake = makeTempDir();
  fs.mkdirSync(path.join(fake, "identities"));
  try {
    assert.equal(hasListableIdentities(fake), false);
  } finally {
    rmrf(fake);
  }
});

test("hasListableIdentities: false when subdir has no identity.json", () => {
  const fake = makeTempDir();
  fs.mkdirSync(path.join(fake, "identities", "empty"), { recursive: true });
  try {
    assert.equal(hasListableIdentities(fake), false);
  } finally {
    rmrf(fake);
  }
});

test("hasListableIdentities: true when a subdir has identity.json", () => {
  const fake = makeTempDir();
  makeIdentity(fake, "a");
  try {
    assert.equal(hasListableIdentities(fake), true);
    assert.deepEqual(listIdentitySlugs(fake), ["a"]);
  } finally {
    rmrf(fake);
  }
});

test("hasListableIdentities: does not throw when identities is a regular file", () => {
  const fake = makeTempDir();
  fs.writeFileSync(path.join(fake, "identities"), "not a dir", "utf8");
  try {
    assert.equal(hasListableIdentities(fake), false);
  } finally {
    rmrf(fake);
  }
});

test("resolveHome falls back to legacy when new dir exists but empty and legacy holds identities", (t) => {
  const fake = makeTempDir();
  fs.mkdirSync(path.join(fake, ".wakefile"));
  makeIdentity(path.join(fake, ".agent-identity"), "legacy-bot");
  t.mock.method(os, "homedir", () => fake);
  try {
    assert.equal(resolveHome({}), path.join(fake, ".agent-identity"));
  } finally {
    rmrf(fake);
  }
});

test("resolveHome uses new dir when both homes hold identities", (t) => {
  const fake = makeTempDir();
  makeIdentity(path.join(fake, ".wakefile"), "new-bot");
  makeIdentity(path.join(fake, ".agent-identity"), "legacy-bot");
  t.mock.method(os, "homedir", () => fake);
  try {
    assert.equal(resolveHome({}), path.join(fake, ".wakefile"));
  } finally {
    rmrf(fake);
  }
});

test("detectDualHome returns null when only new home holds identities", (t) => {
  const fake = makeTempDir();
  makeIdentity(path.join(fake, ".wakefile"), "new-bot");
  t.mock.method(os, "homedir", () => fake);
  try {
    assert.equal(detectDualHome({}), null);
  } finally {
    rmrf(fake);
  }
});

test("detectDualHome reports legacy count when both homes hold identities", (t) => {
  const fake = makeTempDir();
  makeIdentity(path.join(fake, ".wakefile"), "new-bot");
  makeIdentity(path.join(fake, ".agent-identity"), "legacy-a");
  makeIdentity(path.join(fake, ".agent-identity"), "legacy-b");
  t.mock.method(os, "homedir", () => fake);
  try {
    const notice = detectDualHome({});
    assert.ok(notice);
    assert.equal(notice.legacyCount, 2);
    assert.equal(notice.legacyHome, path.join(fake, ".agent-identity"));
    assert.equal(notice.newHome, path.join(fake, ".wakefile"));
  } finally {
    rmrf(fake);
  }
});

test("detectDualHome returns null when explicit env is set", (t) => {
  const fake = makeTempDir();
  makeIdentity(path.join(fake, ".wakefile"), "new-bot");
  makeIdentity(path.join(fake, ".agent-identity"), "legacy-bot");
  t.mock.method(os, "homedir", () => fake);
  try {
    assert.equal(detectDualHome({ WAKEFILE_HOME: "/x" }), null);
    assert.equal(detectDualHome({ AGENT_IDENTITY_HOME: "/y" }), null);
  } finally {
    rmrf(fake);
  }
});
