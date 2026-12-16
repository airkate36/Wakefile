import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  makeTempDir,
  rmrf,
  makeIdentityDir,
  writeIdentity,
  writeFile,
  TEST_UID,
  wakeCfg,
} from "./helpers.js";
import { parseJsonText, stripBom } from "../src/util/fs.js";
import { loadIdentity, parseIdentityJson } from "../src/identity.js";
import { parseWakeJson, loadWakeConfig, runWake } from "../src/wake.js";
import { parseSessionLockRecord, readSessionLock, bindSession, sessionLockPath } from "../src/session.js";
import { parsePending, pendingPath, readPendingChoice, writePendingRecord } from "../src/choice.js";
import { loadPersonaPack, validatePersonaPackManifest } from "../src/persona-pack.js";
import { parseDefinitionHistory, loadDefinitionHistory } from "../src/definition.js";
import { parseDefinitionProposals } from "../src/definition-proposal.js";
import { parseProvidersConfig, loadProvidersFile } from "../src/provider/registry.js";
import { parseIdentityJson as parseExportIdentityJson, readIdentityJson } from "../src/export.js";
import { AgentIdentityError } from "../src/errors.js";

const BOM = "\uFEFF";

test("BOM util: stripBom removes only one leading BOM; parseJsonText tolerates BOM only at start", () => {
  assert.equal(stripBom(BOM + "{}"), "{}");
  assert.equal(stripBom("{" + "\"a\":\"" + BOM + "\"}"), "{\"a\":\"" + BOM + "\"}");
  assert.equal(stripBom(BOM + BOM + "{}"), BOM + "{}");
  assert.deepEqual(parseJsonText(BOM + '{"a":1}'), { a: 1 });
  assert.throws(() => parseJsonText("x" + BOM));
  // A mid-file BOM is preserved as data.
  assert.equal((parseJsonText('{"a":"' + BOM + '"}') as { a: string }).a, BOM);
});

function hasCode(code: string) {
  return (err: unknown): boolean => err instanceof AgentIdentityError && err.code === code;
}

test("BOM identity.json: strict loader, export loader and choice path accept a BOM identically", () => {
  const root = makeTempDir("ai-bom-id-");
  try {
    const dir = makeIdentityDir(root);
    writeIdentity(dir);
    const idFile = path.join(dir, "identity.json");
    const raw = fs.readFileSync(idFile);
    fs.writeFileSync(idFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), raw]));
    const cfg = loadIdentity(dir);
    assert.equal(cfg.uid, TEST_UID);
    assert.equal(parseIdentityJson(BOM + raw.toString("utf8")).uid, TEST_UID);
    assert.equal(readIdentityJson(dir).uid, TEST_UID);
    assert.equal(parseExportIdentityJson(BOM + raw.toString("utf8")).uid, TEST_UID);
  } finally {
    rmrf(root);
  }
});

test("BOM wake.json: parser and loader strip a leading BOM; invalid JSON still fails", async () => {
  const root = makeTempDir("ai-bom-wake-");
  try {
    const dir = makeIdentityDir(root);
    writeIdentity(dir);
    writeFile(path.join(dir, "persona", "00.md"), "You are Test.");
    const cfg = loadIdentity(dir);
    const w = wakeCfg({ defaults: { max_chars: 1234 } });
    const plain = JSON.stringify(w);
    assert.equal(parseWakeJson(BOM + plain).defaults?.max_chars, 1234);
    fs.writeFileSync(path.join(dir, "wake.json"), BOM + plain, "utf8");
    const loaded = loadWakeConfig(dir, cfg);
    assert.equal(loaded?.defaults?.max_chars, 1234);
    assert.throws(() => parseWakeJson(BOM + "{bad"), hasCode("SCHEMA_INVALID"));
    // runWake end-to-end with a BOM wake.json
    const state = path.join(root, "state");
    const out = await runWake({ identityDir: dir, cfg, wakeConfig: loaded, stateDir: state, sessionId: "bom-sess" });
    assert.ok(out.text.includes("## Persona"), out.text);
  } finally {
    rmrf(root);
  }
});

test("BOM session lock: parser and reader accept a BOM like pack.json; no BOM and invalid cases unchanged", () => {
  const root = makeTempDir("ai-bom-lock-");
  try {
    const state = path.join(root, "state");
    writePendingRecord(state, "s-bom", { mode: "identity", identityId: "alpha", personaPack: "p" });
    bindSession(state, "s-bom", TEST_UID, "alpha", "deadbeef", { personaPack: "p" });
    const p = sessionLockPath(state, "s-bom");
    const raw = fs.readFileSync(p, "utf8");
    assert.equal(readSessionLock(state, "s-bom")?.session_id, "s-bom");
    fs.writeFileSync(p, BOM + raw, "utf8");
    const lock = readSessionLock(state, "s-bom");
    assert.equal(lock?.session_id, "s-bom");
    assert.equal(lock?.persona_pack, "p");
    assert.equal(parseSessionLockRecord(BOM + raw, p).session_id, "s-bom");
    assert.equal(parseSessionLockRecord(raw, p).session_id, "s-bom");
    fs.writeFileSync(p, BOM + "{not json", "utf8");
    assert.throws(() => readSessionLock(state, "s-bom"), hasCode("SESSION_STATE_CORRUPT"));
    fs.writeFileSync(p, raw.replace('"schema": 1', '"schema": 2'), "utf8");
    assert.throws(() => readSessionLock(state, "s-bom"), hasCode("SESSION_STATE_CORRUPT"));
  } finally {
    rmrf(root);
  }
});

test("BOM pending: parser and reader accept a BOM; invalid JSON still PENDING_INVALID", () => {
  const root = makeTempDir("ai-bom-pending-");
  try {
    const state = path.join(root, "state");
    writePendingRecord(state, "s-p", { mode: "identity", identityId: "alpha", personaPack: "p" });
    const pp = pendingPath(state, "s-p");
    const raw = fs.readFileSync(pp, "utf8");
    fs.writeFileSync(pp, BOM + raw, "utf8");
    assert.equal(readPendingChoice(state, "s-p")?.persona_pack, "p");
    assert.equal(parsePending(BOM + raw, "s-p").persona_pack, "p");
    assert.throws(() => parsePending(BOM + "{bad", "s-p"), hasCode("PENDING_INVALID"));
  } finally {
    rmrf(root);
  }
});

test("BOM persona pack.json: loader accepts a BOM exactly like a session lock; bad JSON and bad UTF-8 still fail", () => {
  const root = makeTempDir("ai-bom-pack-");
  try {
    const dir = makeIdentityDir(root);
    writeIdentity(dir);
    const cfg = loadIdentity(dir);
    const packDir = path.join(dir, "persona-packs", "bompack");
    fs.mkdirSync(packDir, { recursive: true });
    fs.writeFileSync(path.join(packDir, "a.md"), "内容", "utf8");
    fs.writeFileSync(
      path.join(packDir, "pack.json"),
      BOM + JSON.stringify({ schema: 1, slug: "bompack", name: "BOM包", blocks: ["a.md"] }),
      "utf8"
    );
    const pack = loadPersonaPack(dir, cfg, "bompack");
    assert.equal(pack.text, "内容");
    assert.equal(pack.slug, "bompack");
    // manifest parsed directly from decoded text with BOM
    assert.equal(validatePersonaPackManifest(parseJsonText(BOM + JSON.stringify({ schema: 1, slug: "bompack", name: "N", blocks: ["a.md"] })), "bompack").slug, "bompack");
    // invalid UTF-8 bytes still rejected
    fs.writeFileSync(path.join(packDir, "pack.json"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from([0x7b, 0xff, 0xfe, 0x7d])]));
    assert.throws(() => loadPersonaPack(dir, cfg, "bompack"), (e: unknown) => hasCode("SCHEMA_INVALID")(e) || hasCode("SCHEMA_INVALID")(e));
    // invalid JSON after BOM rejected with pack slug
    fs.writeFileSync(path.join(packDir, "pack.json"), BOM + "{bad", "utf8");
    assert.throws(
      () => loadPersonaPack(dir, cfg, "bompack"),
      (e: unknown) => hasCode("SCHEMA_INVALID")(e) && /bompack/.test((e as Error).message)
    );
  } finally {
    rmrf(root);
  }
});

test("BOM definition history / proposals: leading BOM on first line accepted; corrupt middle line still rejected", () => {
  const hist = [
    { version: 1, at: "2026-01-01T00:00:00.000Z", author: "user", text: "v1" },
    { version: 2, at: "2026-01-02T00:00:00.000Z", author: "user", text: "v2" },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n";
  const parsed = parseDefinitionHistory(BOM + hist);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]!.text, "v1");
  assert.throws(() => parseDefinitionHistory("\n" + hist), hasCode("DEFINITION_INVALID"));
  assert.throws(() => parseDefinitionHistory(BOM + hist.replace('"v1"', '"v1"x')), hasCode("DEFINITION_INVALID"));

  const prop = {
    id: "0195d0e0-7a5a-7b40-9f42-3e9b0a3c8d11", at: "2026-12-17T03:00:00.000Z", author: "agent",
    base_version: 0, text: "先查证，再回答。", status: "open", decided_by: "user",
    evidence: [{ quote: "先查证，再下结论。", source: "local-memory.jsonl", verified: true }, { quote: "回答尽量简洁，直接给证据。", verified: true }],
  };
  assert.equal(parseDefinitionProposals(BOM + JSON.stringify(prop) + "\n").length, 1);
  assert.throws(() => parseDefinitionProposals(BOM + "not json\n"), hasCode("DEFINITION_INVALID"));
});

test("BOM providers.json: registry parser accepts a leading BOM; invalid content still SCHEMA_INVALID", () => {
  const cfg = { schema: 1, providers: { local: { type: "local", data_dir: "mem", trusted: true } }, default: "local" };
  const p = parseProvidersConfig(BOM + JSON.stringify(cfg));
  assert.equal(p.default, "local");
  assert.throws(() => parseProvidersConfig(BOM + "{bad"), hasCode("SCHEMA_INVALID"));
  const root = makeTempDir("ai-bom-prov-");
  try {
    const dir = makeIdentityDir(root);
    writeIdentity(dir);
    fs.writeFileSync(path.join(dir, "providers.json"), BOM + JSON.stringify(cfg), "utf8");
    assert.equal(loadProvidersFile(dir)?.default, "local");
  } finally {
    rmrf(root);
  }
});
