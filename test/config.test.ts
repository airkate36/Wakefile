import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveHome, resolvePaths } from "../src/config.js";
import { makeTempDir, rmrf } from "./helpers.js";

test("WAKEFILE_HOME wins over AGENT_IDENTITY_HOME", () => {
  assert.equal(
    resolveHome({ WAKEFILE_HOME: "/wake/home", AGENT_IDENTITY_HOME: "/legacy/home" }),
    "/wake/home"
  );
});

test("AGENT_IDENTITY_HOME is still honored as a legacy env", () => {
  assert.equal(resolveHome({ AGENT_IDENTITY_HOME: "/legacy/home" }), "/legacy/home");
});

test("explicit env values are trimmed", () => {
  assert.equal(resolveHome({ WAKEFILE_HOME: "  /wake/home  " }), "/wake/home");
});

test("default is ~/.wakefile when neither directory exists", (t) => {
  const fake = makeTempDir();
  const homedirMock = t.mock.method(os, "homedir", () => fake);
  try {
    assert.equal(resolveHome({}), path.join(fake, ".wakefile"));
  } finally {
    rmrf(fake);
  }
  assert.ok(homedirMock.mock.callCount() >= 1);
});

test("falls back to ~/.agent-identity when new dir missing but legacy dir exists", (t) => {
  const fake = makeTempDir();
  fs.mkdirSync(path.join(fake, ".agent-identity"));
  t.mock.method(os, "homedir", () => fake);
  try {
    assert.equal(resolveHome({}), path.join(fake, ".agent-identity"));
  } finally {
    rmrf(fake);
  }
});

test("does not fall back when ~/.wakefile already exists", (t) => {
  const fake = makeTempDir();
  fs.mkdirSync(path.join(fake, ".wakefile"));
  fs.mkdirSync(path.join(fake, ".agent-identity"));
  t.mock.method(os, "homedir", () => fake);
  try {
    assert.equal(resolveHome({}), path.join(fake, ".wakefile"));
  } finally {
    rmrf(fake);
  }
});

test("resolvePaths derives identitiesDir/stateDir from the resolved home", () => {
  const paths = resolvePaths({ env: { WAKEFILE_HOME: "/wake/home" } });
  assert.equal(paths.home, path.resolve("/wake/home"));
  assert.equal(paths.identitiesDir, path.join(path.resolve("/wake/home"), "identities"));
  assert.equal(paths.stateDir, path.join(path.resolve("/wake/home"), "state"));
});
