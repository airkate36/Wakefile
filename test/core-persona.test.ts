import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  makeTempDir,
  rmrf,
  makeIdentityDir,
  writeIdentity,
  writeFile,
} from "./helpers.js";
import { loadIdentity } from "../src/identity.js";
import { loadPersona } from "../src/persona.js";
import { loadHandoff } from "../src/handoff.js";

test("persona default reads persona/*.md sorted by name", () => {
  const root = makeTempDir();
  const dir = makeIdentityDir(root);
  writeIdentity(dir);
  writeFile(path.join(dir, "persona", "10-tone.md"), "TONE");
  writeFile(path.join(dir, "persona", "00-base.md"), "BASE");
  const r = loadPersona(dir, undefined);
  assert.equal(r.text, "BASE\nTONE");
  assert.deepEqual(r.sources, ["persona/00-base.md", "persona/10-tone.md"]);
  assert.deepEqual(r.warnings, []);
  rmrf(root);
});

test("persona explicit array respects order", () => {
  const root = makeTempDir();
  const dir = makeIdentityDir(root);
  writeIdentity(dir, { persona: ["persona/10-tone.md", "persona/00-base.md"] });
  writeFile(path.join(dir, "persona", "10-tone.md"), "TONE");
  writeFile(path.join(dir, "persona", "00-base.md"), "BASE");
  const r = loadPersona(dir, ["persona/10-tone.md", "persona/00-base.md"]);
  assert.equal(r.text, "TONE\nBASE");
  assert.deepEqual(r.sources, ["persona/10-tone.md", "persona/00-base.md"]);
  rmrf(root);
});

test("persona empty array means no persona", () => {
  const root = makeTempDir();
  const dir = makeIdentityDir(root);
  writeIdentity(dir, { persona: [] });
  writeFile(path.join(dir, "persona", "00-base.md"), "BASE");
  const r = loadPersona(dir, []);
  assert.equal(r.text, "");
  assert.deepEqual(r.sources, []);
  rmrf(root);
});

test("persona unreferenced files yield warning", () => {
  const root = makeTempDir();
  const dir = makeIdentityDir(root);
  writeIdentity(dir, { persona: ["persona/00-base.md"] });
  writeFile(path.join(dir, "persona", "00-base.md"), "BASE");
  writeFile(path.join(dir, "persona", "10-tone.md"), "TONE");
  const r = loadPersona(dir, ["persona/00-base.md"]);
  assert.equal(r.text, "BASE");
  assert.ok(
    r.warnings.some((w) => w.includes("PERSONA_UNREFERENCED_FILES")),
    `expected PERSONA_UNREFERENCED_FILES in ${r.warnings.join(", ")}`
  );
  rmrf(root);
});

test("persona referenced missing file throws SCHEMA_INVALID", () => {
  const root = makeTempDir();
  const dir = makeIdentityDir(root);
  writeIdentity(dir, { persona: ["persona/nope.md"] });
  assert.throws(
    () => loadPersona(dir, ["persona/nope.md"]),
    (err: { code?: string }) => err.code === "SCHEMA_INVALID"
  );
  rmrf(root);
});

test("handoff missing yields empty handoff", () => {
  const root = makeTempDir();
  const dir = makeIdentityDir(root);
  writeIdentity(dir);
  const cfg = loadIdentity(dir);
  const h = loadHandoff(dir, cfg);
  assert.equal(h.text, "");
  assert.equal(h.source, null);
  rmrf(root);
});

test("handoff present is read with source path", () => {
  const root = makeTempDir();
  const dir = makeIdentityDir(root);
  writeIdentity(dir);
  writeFile(path.join(dir, "handoff.md"), "CONTINUING WORK");
  const cfg = loadIdentity(dir);
  const h = loadHandoff(dir, cfg);
  assert.equal(h.text, "CONTINUING WORK");
  assert.equal(h.source, "handoff.md");
  rmrf(root);
});

test("handoff empty file is treated as missing", () => {
  const root = makeTempDir();
  const dir = makeIdentityDir(root);
  writeIdentity(dir);
  writeFile(path.join(dir, "handoff.md"), "   \n");
  const cfg = loadIdentity(dir);
  const h = loadHandoff(dir, cfg);
  assert.equal(h.text, "");
  assert.equal(h.source, null);
  rmrf(root);
});
