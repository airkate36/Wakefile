/**
 * Phase A — candidate inbox core (task book §四 A-1 … A-10).
 * Pure unit tests: temp identity dirs under tests/.tmp, no DSH / Client.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  CANDIDATES_FILENAME,
  MAX_OPEN_CANDIDATES,
  SOUL_DIRNAME,
  decideCandidate,
  getCandidate,
  ingestCandidates,
  listCandidates,
  loadCandidates,
} from "../src/candidate.js";
import { run as runCandidatesCli } from "../src/commands/candidates.js";
import { AgentIdentityError } from "../src/errors.js";
import { listDefinitionProposals } from "../src/definition-proposal.js";
import { rememberWithProvider } from "../src/provider/index.js";
import { appendSoulVersion, SOUL_ACTIVE_FILENAME, SOUL_HISTORY_FILENAME } from "../src/soul.js";
import { captureOutput, rmrf, writeFile, writeIdentity } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const REPO_ROOT = path.resolve(path.dirname(CLI), "..", "..");
const TMP_ROOT = path.join(REPO_ROOT, "tests", ".tmp");

const Q_EDITOR = "编辑器用 VS Code";
const Q_CITY = "我住在杭州";
const Q_CONCLUSION = "请以后回答都先给结论再给理由";

const TRANSCRIPT = [
  "[m1 user] 我平时用 Python 写脚本，编辑器用 VS Code。",
  "[m2 agent] 好的，记下了。",
  "[m3 user] 请以后回答都先给结论再给理由，",
  "        不要绕弯子。",
  "[m4 user] 我的 API key 是 sk-abcdefghijklmnopqrstuvwxyz0123456789",
  "[m5 user] 我住在杭州。",
].join("\n");

const LOCAL_PROVIDERS = JSON.stringify({
  schema: 1,
  default: "local",
  providers: { local: { type: "local", data_dir: "memory", trusted: true } },
});

function makeTmp(t: { after: (fn: () => void) => void }): string {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, "cand-"));
  t.after(() => rmrf(dir));
  return dir;
}

function makeIdentity(t: { after: (fn: () => void) => void }): string {
  const dir = makeTmp(t);
  writeIdentity(dir);
  writeFile(path.join(dir, "providers.json"), LOCAL_PROVIDERS);
  return dir;
}

function memoryItem(text: string, quote = Q_CITY) {
  return { kind: "memory", text, evidence: [{ quote }] };
}

function soulItem(text: string, quotes = [Q_EDITOR, Q_CONCLUSION]) {
  return { kind: "soul", text, evidence: quotes.map((quote) => ({ quote })), reason: "用户明确表达的偏好" };
}

async function ingest(dir: string, items: unknown[], overrides: Record<string, unknown> = {}) {
  return ingestCandidates(dir, { items, transcript: TRANSCRIPT, origin: "distill", ...overrides });
}

function readStore(dir: string): string[] {
  const p = path.join(dir, CANDIDATES_FILENAME);
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, "utf8").split("\n").filter((l) => l.trim().length > 0);
}

function runCli(home: string, args: string[], input?: string) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, AGENT_IDENTITY_HOME: home },
    encoding: "utf8",
    timeout: 30000,
    ...(input !== undefined ? { input } : {}),
  });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

/** Identity dir addressable through the CLI: <home>/identities/<id>. */
function makeHome(t: { after: (fn: () => void) => void }): { home: string; dir: string } {
  const home = makeTmp(t);
  const dir = path.join(home, "identities", "nova");
  fs.mkdirSync(dir, { recursive: true });
  writeIdentity(dir, { id: "nova", name: "Nova" });
  writeFile(path.join(dir, "providers.json"), LOCAL_PROVIDERS);
  return { home, dir };
}

async function expectError(fn: () => Promise<unknown>, code: string, pattern?: RegExp): Promise<AgentIdentityError> {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof AgentIdentityError, `expected AgentIdentityError, got ${String(err)}`);
    assert.equal(err.code, code, `expected code ${code}, got ${err.code}: ${err.message}`);
    if (pattern !== undefined) assert.match(err.message, pattern);
    return err;
  }
  throw new Error(`expected ${code} to be thrown`);
}

/* ------------------------------------------------------------------ */
/* A-1 ingest 写入                                                     */
/* ------------------------------------------------------------------ */

test("A-1 ingest adds memory and soul candidates with verified transcript evidence", async (t) => {
  const dir = makeIdentity(t);
  const result = await ingest(dir, [
    memoryItem("用户住在杭州"),
    soulItem("回答先给结论再给理由"),
  ]);
  assert.equal(result.added, 2);
  assert.deepEqual(result.dropped, []);
  assert.deepEqual(result.warnings, []);

  const stored = loadCandidates(dir);
  assert.equal(stored.length, 2);
  const [mem, soul] = stored;
  assert.ok(mem && soul);

  // ids are UUIDv7; timestamps ISO; author agent; status open; decided_by user
  for (const c of stored) {
    assert.match(c.id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.ok(!Number.isNaN(Date.parse(c.at)));
    assert.equal(c.author, "agent");
    assert.equal(c.status, "open");
    assert.equal(c.decided_by, "user");
    assert.equal(c.origin, "distill");
    assert.equal(c.decided_at, undefined);
    assert.equal(c.applied, undefined);
    for (const e of c.evidence) {
      assert.equal(e.source, "transcript");
      assert.equal(e.verified, true);
      assert.equal(e.ref, undefined);
    }
  }
  assert.equal(mem.kind, "memory");
  assert.equal(mem.text, "用户住在杭州");
  assert.equal(mem.reason, undefined);
  assert.equal(mem.evidence.length, 1);
  assert.equal(soul.kind, "soul");
  assert.equal(soul.reason, "用户明确表达的偏好");
  assert.equal(soul.evidence.length, 2);

  // JSONL on disk, one object per line, only the whitelisted fields
  const lines = readStore(dir);
  assert.equal(lines.length, 2);
  const raw = JSON.parse(lines[1]!) as Record<string, unknown>;
  assert.deepEqual(Object.keys(raw).sort(), [
    "at", "author", "decided_by", "evidence", "id", "kind", "origin", "reason", "status", "text",
  ]);
  // a soul candidate with a single quote is structurally invalid
  const one = await ingest(dir, [{ kind: "soul", text: "x", evidence: [{ quote: Q_EDITOR }] }]);
  assert.equal(one.added, 0);
  assert.equal(one.dropped[0]?.reason, "INVALID_ITEM");
});

test("A-1 session and window are recorded on every candidate", async (t) => {
  const dir = makeIdentity(t);
  const result = await ingest(dir, [memoryItem("用户住在杭州")], { session: "s-1", window: { from: 3, to: 9 } });
  assert.equal(result.added, 1);
  const c = await getCandidate(dir, (await listCandidates(dir))[0]!.id);
  assert.equal(c.origin_session, "s-1");
  assert.deepEqual(c.window, { from: 3, to: 9, digest: (await import("node:crypto")).createHash("sha256").update(TRANSCRIPT).digest("hex") });
});

/* ------------------------------------------------------------------ */
/* A-2 证据校验                                                        */
/* ------------------------------------------------------------------ */

test("A-2 quotes must be verbatim in the transcript; a miss drops the item and writes nothing", async (t) => {
  const dir = makeIdentity(t);
  const result = await ingest(dir, [
    memoryItem("用户住在上海", "用户住在上海"),
    memoryItem("用户住在杭州"),
  ]);
  assert.equal(result.added, 1);
  assert.equal(result.dropped.length, 1);
  assert.equal(result.dropped[0]?.index, 0);
  assert.equal(result.dropped[0]?.reason, "EVIDENCE_MISMATCH");
  assert.match(result.dropped[0]?.detail ?? "", /evidence\[0\]/);
  const stored = loadCandidates(dir);
  assert.equal(stored.length, 1);
  assert.equal(stored[0]?.text, "用户住在杭州");
});

test("A-2 a ref pins the quote to its transcript segment", async (t) => {
  const dir = makeIdentity(t);
  const result = await ingest(dir, [
    // right quote, wrong segment
    { kind: "memory", text: "用户住在杭州", evidence: [{ quote: Q_CITY, ref: "m1" }] },
    // right quote, right segment
    { kind: "memory", text: "用户住在杭州", evidence: [{ quote: Q_CITY, ref: "m5" }] },
    // nonexistent segment
    { kind: "memory", text: "用户住在杭州", evidence: [{ quote: Q_CITY, ref: "m99" }] },
    // malformed ref is a structural error
    { kind: "memory", text: "用户住在杭州", evidence: [{ quote: Q_CITY, ref: "12" }] },
  ]);
  assert.equal(result.added, 1);
  assert.deepEqual(
    result.dropped.map((d) => [d.index, d.reason]),
    [
      [0, "EVIDENCE_MISMATCH"],
      [2, "EVIDENCE_MISMATCH"],
      [3, "INVALID_ITEM"],
    ]
  );
  const c = loadCandidates(dir)[0]!;
  assert.equal(c.evidence[0]?.ref, "m5");
});

test("A-2 quote comparison folds whitespace only (multi-line quote matches across the line break)", async (t) => {
  const dir = makeIdentity(t);
  // m3 is split over two physical lines in TRANSCRIPT
  const result = await ingest(dir, [
    { kind: "memory", text: "回答先结论后理由", evidence: [{ quote: "先给结论再给理由， 不要绕弯子。", ref: "m3" }] },
  ]);
  assert.equal(result.added, 1, JSON.stringify(result.dropped));
  // a changed character is still a miss
  const miss = await ingest(dir, [
    { kind: "memory", text: "回答先结论后理由", evidence: [{ quote: "先给结论再给理由，不要绕圈子。", ref: "m3" }] },
  ]);
  assert.equal(miss.added, 0);
  assert.equal(miss.dropped[0]?.reason, "EVIDENCE_MISMATCH");
});

test("A-2 duplicate quotes cannot count as two pieces of evidence", async (t) => {
  const dir = makeIdentity(t);
  const result = await ingest(dir, [
    { kind: "memory", text: "用户住在杭州", evidence: [{ quote: Q_CITY, ref: "m5" }, { quote: "  我住在杭州  ", ref: "m5" }] },
    { kind: "memory", text: "用户用 VS Code", evidence: [{ quote: Q_EDITOR, ref: "m1" }, { quote: Q_EDITOR, ref: "m1" }] },
  ]);
  assert.equal(result.added, 0);
  assert.deepEqual(result.dropped.map((d) => d.reason), ["EVIDENCE_DUPLICATE", "EVIDENCE_DUPLICATE"]);
  assert.equal(readStore(dir).length, 0);
});

/* ------------------------------------------------------------------ */
/* A-3 上限                                                            */
/* ------------------------------------------------------------------ */

test("A-3 open caps: memory 50, soul 20; the overflow is dropped with INBOX_FULL and nothing is lost", async (t) => {
  const dir = makeIdentity(t);
  for (let batch = 0; batch < 5; batch += 1) {
    const items = Array.from({ length: 10 }, (_, i) => memoryItem(`memory fact #${batch * 10 + i}`));
    const r = await ingest(dir, items);
    assert.equal(r.added, 10, JSON.stringify(r.dropped));
  }
  const over = await ingest(dir, [memoryItem("memory fact #50"), soulItem("soul trait #0")]);
  assert.equal(over.added, 1, JSON.stringify(over.dropped));
  assert.equal(over.dropped[0]?.reason, "INBOX_FULL");
  assert.match(over.dropped[0]?.detail ?? "", /memory: 50 open/);
  assert.equal((await listCandidates(dir, { kind: "memory" })).length, MAX_OPEN_CANDIDATES.memory);

  // soul cap 20
  // (one soul candidate — "soul trait #0" — was already added by the call above)
  for (let batch = 0; batch < 2; batch += 1) {
    const items = Array.from({ length: 10 }, (_, i) => soulItem(`soul trait #${batch * 10 + i + 1}`));
    const r = await ingest(dir, items);
    assert.equal(r.added, batch === 0 ? 10 : 9, JSON.stringify(r.dropped));
    if (batch === 1) assert.deepEqual(r.dropped.map((d) => d.reason), ["INBOX_FULL"]);
  }
  assert.equal((await listCandidates(dir, { kind: "soul" })).length, MAX_OPEN_CANDIDATES.soul);
  const soulOver = await ingest(dir, [soulItem("soul trait #99")]);
  assert.equal(soulOver.added, 0);
  assert.equal(soulOver.dropped[0]?.reason, "INBOX_FULL");

  // the store is intact: 50 + 20 lines
  assert.equal(readStore(dir).length, 70);
});

test("A-3 a cap only counts open candidates: rejecting frees a slot", async (t) => {
  const dir = makeIdentity(t);
  for (let batch = 0; batch < 2; batch += 1) {
    await ingest(dir, Array.from({ length: 10 }, (_, i) => soulItem(`soul trait #${batch * 10 + i}`)));
  }
  const open = await listCandidates(dir);
  assert.equal(open.length, 20);
  await decideCandidate(dir, open[0]!.id, { action: "reject" });
  const again = await ingest(dir, [soulItem("soul trait #new")]);
  assert.equal(again.added, 1, JSON.stringify(again.dropped));
  assert.equal((await listCandidates(dir)).length, 20);
});

/* ------------------------------------------------------------------ */
/* A-4 结构错误                                                        */
/* ------------------------------------------------------------------ */

test("A-4 structural errors in the envelope throw; per-item problems are reported, never silently ignored", async (t) => {
  const dir = makeIdentity(t);
  await expectError(() => ingest(dir, { kind: "memory" } as unknown as unknown[]), "CANDIDATE_INVALID", /items must be an array/);
  await expectError(() => ingest(dir, { candidates: "nope" } as unknown as unknown[]), "CANDIDATE_INVALID", /items must be an array/);
  await expectError(() => ingest(dir, Array.from({ length: 11 }, (_, i) => memoryItem(`m${i}`))), "CANDIDATE_INVALID", /at most 10/);
  await expectError(() => ingest(dir, [memoryItem("x")], { origin: "robot" as unknown as "distill" }), "CANDIDATE_INVALID", /origin/);
  await expectError(() => ingest(dir, [memoryItem("x")], { window: { from: 5, to: 1 } }), "CANDIDATE_INVALID", /window/);
  // nothing was written by the rejected calls
  assert.equal(readStore(dir).length, 0);

  // {candidates:[...]} envelope is accepted
  const enveloped = await ingest(dir, { candidates: [memoryItem("用户住在杭州")] } as unknown as unknown[]);
  assert.equal(enveloped.added, 1);

  const mixed = await ingest(dir, [
    "not an object",
    42,
    { kind: "memory", text: "ok", evidence: [{ quote: Q_CITY }] },
    { kind: "memory", text: "ok", evidence: [{ quote: Q_CITY }], extra: 1 },
    { kind: "habit", text: "ok", evidence: [{ quote: Q_CITY }] },
    { kind: "memory", text: "", evidence: [{ quote: Q_CITY }] },
    { kind: "memory", text: "ok", evidence: [] },
    { kind: "memory", text: "ok", evidence: [{ quote: Q_CITY, source: "local" }] },
    { kind: "memory", text: "x".repeat(2001), evidence: [{ quote: Q_CITY }] },
    { kind: "soul", text: "x".repeat(801), evidence: [{ quote: Q_CITY }, { quote: Q_EDITOR }] },
    { kind: "memory", text: "ok", evidence: [{ quote: "q".repeat(401) }] },
  ], { maxItems: 11 });
  assert.equal(mixed.added, 1);
  assert.equal(mixed.dropped.length, 10);
  assert.ok(mixed.dropped.every((d) => d.reason === "INVALID_ITEM" && d.detail.length > 0));
  assert.deepEqual(mixed.dropped.map((d) => d.index), [0, 1, 3, 4, 5, 6, 7, 8, 9, 10].filter((i) => i !== 2));
  // one from the enveloped call above + one from this batch
  assert.equal(readStore(dir).length, 2);
});

test("A-4 the kind filter drops other kinds with KIND_FILTERED instead of storing them", async (t) => {
  const dir = makeIdentity(t);
  const r = await ingest(dir, [memoryItem("用户住在杭州"), soulItem("回答先结论")], { kind: "memory" });
  assert.equal(r.added, 1);
  assert.deepEqual(r.dropped.map((d) => d.reason), ["KIND_FILTERED"]);
});

/* ------------------------------------------------------------------ */
/* A-5 去重                                                            */
/* ------------------------------------------------------------------ */

test("A-5 duplicates: open twin, previously rejected twin, and text already in the local provider", async (t) => {
  const dir = makeIdentity(t);
  // seed the local provider with an existing memory
  await rememberWithProvider({ identityDir: dir, uid: "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d11", text: "用户喜欢 Python" });

  const first = await ingest(dir, [
    memoryItem("用户住在杭州"),
    memoryItem("  用户住在杭州  "), // same normalized text, same batch
    memoryItem("用户喜欢 Python"), // already remembered
    soulItem("用户喜欢 Python"), // soul is not checked against memory
  ]);
  assert.equal(first.added, 2, JSON.stringify(first.dropped));
  assert.deepEqual(
    first.dropped.map((d) => d.reason),
    ["DUPLICATE_OPEN", "ALREADY_REMEMBERED"]
  );

  // same text again in a later call -> still a duplicate of the open one
  const second = await ingest(dir, [memoryItem("用户住在杭州")]);
  assert.equal(second.added, 0);
  assert.equal(second.dropped[0]?.reason, "DUPLICATE_OPEN");

  // reject it, then the same text is PREVIOUSLY_REJECTED (not re-added)
  const open = await getCandidate(dir, (await listCandidates(dir, { kind: "memory" }))[0]!.id);
  await decideCandidate(dir, open.id, { action: "reject" });
  const third = await ingest(dir, [memoryItem("用户住在杭州")]);
  assert.equal(third.added, 0);
  assert.equal(third.dropped[0]?.reason, "PREVIOUSLY_REJECTED");
  assert.equal((await listCandidates(dir)).length, 1);

  // after accept, the same text is ALREADY_REMEMBERED (the provider now holds it)
  const soul = (await listCandidates(dir))[0]!;
  assert.equal(soul.kind, "soul");
  await decideCandidate(dir, soul.id, { action: "accept" });
  const mem = await ingest(dir, [memoryItem("用户住在杭州")]);
  assert.equal(mem.dropped[0]?.reason, "PREVIOUSLY_REJECTED");
});

test("A-5 ALREADY_REMEMBERED is skipped (not faked) when the provider cannot be checked", async (t) => {
  const dir = makeIdentity(t);
  fs.rmSync(path.join(dir, "providers.json"));
  // a record sits in the default data dir, but no provider is configured, so the
  // store cannot be attributed to a provider and is not consulted
  writeFile(path.join(dir, "memory", "local-memory.jsonl"), JSON.stringify({ id: "x", text: "用户喜欢 Python" }) + "\n");
  const r = await ingest(dir, [memoryItem("用户喜欢 Python")]);
  assert.equal(r.added, 1, JSON.stringify(r.dropped));
});

/* ------------------------------------------------------------------ */
/* A-6 accept / reject                                                 */
/* ------------------------------------------------------------------ */

test("A-6 accept memory writes through the provider with idempotency key candidate:<cid>", async (t) => {
  const dir = makeIdentity(t);
  await ingest(dir, [memoryItem("用户住在杭州")]);
  const open = (await listCandidates(dir))[0]!;
  const res = await decideCandidate(dir, open.id, { action: "accept", note: "同意" });
  assert.equal(res.action, "accept");
  assert.equal(res.candidate.status, "accepted");
  assert.equal(res.candidate.decided_by, "user");
  assert.equal(res.candidate.note, "同意");
  assert.ok(res.candidate.applied && "provider" in res.candidate.applied);
  assert.equal(res.candidate.applied.provider, "local");

  const memFile = path.join(dir, "memory", "local-memory.jsonl");
  const records = fs.readFileSync(memFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal(records.length, 1);
  assert.equal(records[0]?.text, "用户住在杭州");
  assert.equal(records[0]?.idempotency_key, `candidate:${open.id}`);
  assert.equal(res.candidate.applied && "id" in res.candidate.applied ? res.candidate.applied.id : undefined, records[0]?.id);
  assert.equal((await listCandidates(dir)).length, 0);
  assert.equal((await listCandidates(dir, { includeDecided: true })).length, 1);

  // deciding again is CANDIDATE_ALREADY_DECIDED, no second write
  await expectError(() => decideCandidate(dir, open.id, { action: "accept" }), "CANDIDATE_ALREADY_DECIDED");
  assert.equal(fs.readFileSync(memFile, "utf8").trim().split("\n").length, 1);
});

test("A-6 provider idempotency key: a retry with the same key never double-writes", async (t) => {
  const dir = makeIdentity(t);
  const input = { identityDir: dir, uid: "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d11", text: "同一条记忆", idempotencyKey: "candidate:retry-me" };
  const a = await rememberWithProvider(input);
  const b = await rememberWithProvider(input);
  assert.equal(a.id, b.id);
  const records = fs.readFileSync(path.join(dir, "memory", "local-memory.jsonl"), "utf8").trim().split("\n");
  assert.equal(records.length, 1);
  // a different key is a different write
  await rememberWithProvider({ ...input, idempotencyKey: "candidate:other" });
  assert.equal(fs.readFileSync(path.join(dir, "memory", "local-memory.jsonl"), "utf8").trim().split("\n").length, 2);
});

test("A-6 accept soul writes the versioned store; applied.soul_version=1; no soul/<cid>.md / persona/ / memory", async (t) => {
  const dir = makeIdentity(t);
  await ingest(dir, [soulItem("回答先给结论再给理由")]);
  const open = (await listCandidates(dir))[0]!;
  const res = await decideCandidate(dir, open.id, { action: "accept" });
  assert.equal(res.candidate.status, "accepted");
  const applied = res.candidate.applied;
  assert.ok(applied !== undefined && "soul_version" in applied);
  assert.equal(applied.soul_version, 1);

  const active = JSON.parse(fs.readFileSync(path.join(dir, SOUL_DIRNAME, "active.json"), "utf8"));
  assert.equal(active.schema, 1);
  assert.equal(active.version, 1);
  assert.equal(active.entries.length, 1);
  assert.equal(active.entries[0].id, open.id);
  assert.equal(active.entries[0].text, "回答先给结论再给理由");
  assert.equal(active.entries[0].source, "candidate");

  const history = fs.readFileSync(path.join(dir, SOUL_DIRNAME, "history.jsonl"), "utf8").trim().split("\n");
  assert.equal(history.length, 1);
  const rec = JSON.parse(history[0]!);
  assert.equal(rec.version, 1);
  assert.equal(rec.action, "accept");
  assert.equal(rec.entries.length, 1);
  assert.equal(rec.entries[0].id, open.id);

  assert.ok(!fs.existsSync(path.join(dir, SOUL_DIRNAME, `${open.id}.md`)));
  assert.ok(!fs.existsSync(path.join(dir, "persona")));
  assert.ok(!fs.existsSync(path.join(dir, "memory")));
});

test("A-6 soul accept is idempotent across a crash window (existing active entry -> unchanged, no version bump)", async (t) => {
  const dir = makeIdentity(t);
  await ingest(dir, [soulItem("回答先给结论再给理由")]);
  const open = (await listCandidates(dir))[0]!;
  // Simulate the crash window: the soul append landed but the candidate status
  // write did not, so the candidate is still open while the entry is already active.
  await appendSoulVersion(dir, {
    id: open.id,
    text: "回答先给结论再给理由",
    source: "candidate",
    candidate_id: open.id,
    at: new Date().toISOString(),
  });
  const res = await decideCandidate(dir, open.id, { action: "accept" });
  assert.equal(res.candidate.status, "accepted");
  const applied = res.candidate.applied;
  assert.ok(applied !== undefined && "soul_version" in applied);
  assert.equal(applied.soul_version, 1);

  const active = JSON.parse(fs.readFileSync(path.join(dir, SOUL_DIRNAME, "active.json"), "utf8"));
  assert.equal(active.version, 1);
  assert.equal(active.entries.length, 1);
  const history = fs.readFileSync(path.join(dir, SOUL_DIRNAME, "history.jsonl"), "utf8").trim().split("\n");
  assert.equal(history.length, 1);
});

test("A-6 a second soul accept bumps the version to 2 and appends its entry", async (t) => {
  const dir = makeIdentity(t);
  await ingest(dir, [soulItem("回答先给结论再给理由"), soulItem("代码改动先写测试")]);
  const open = await listCandidates(dir);
  const first = await decideCandidate(dir, open[0]!.id, { action: "accept" });
  assert.equal((first.candidate.applied as { soul_version: number }).soul_version, 1);
  const second = await decideCandidate(dir, open[1]!.id, { action: "accept" });
  assert.equal((second.candidate.applied as { soul_version: number }).soul_version, 2);

  const active = JSON.parse(fs.readFileSync(path.join(dir, SOUL_DIRNAME, "active.json"), "utf8"));
  assert.equal(active.version, 2);
  assert.equal(active.entries.length, 2);
  assert.equal(active.entries[0].id, open[0]!.id);
  assert.equal(active.entries[1].id, open[1]!.id);
  const history = fs.readFileSync(path.join(dir, SOUL_DIRNAME, "history.jsonl"), "utf8").trim().split("\n");
  assert.equal(history.length, 2);
  assert.equal(JSON.parse(history[0]!).version, 1);
  assert.equal(JSON.parse(history[1]!).version, 2);
});

test("A-6 a failed provider write leaves the candidate open", async (t) => {
  const dir = makeIdentity(t);
  await ingest(dir, [memoryItem("用户住在杭州")]);
  const open = (await listCandidates(dir))[0]!;
  // make the provider's data_dir impossible to create: a FILE sits where the dir goes
  writeFile(path.join(dir, "memory"), "not a dir\n");
  await expectError(() => decideCandidate(dir, open.id, { action: "accept" }), "PROVIDER_ERROR");
  const after = await getCandidate(dir, open.id);
  assert.equal(after.status, "open");
  assert.equal(after.applied, undefined);
});

test("A-6 reject only flips status and records the note", async (t) => {
  const dir = makeIdentity(t);
  await ingest(dir, [memoryItem("用户住在杭州"), soulItem("回答先给结论再给理由")]);
  const open = await listCandidates(dir);
  const res = await decideCandidate(dir, open[0]!.id, { action: "reject", note: "  不需要  " });
  assert.equal(res.candidate.status, "rejected");
  assert.equal(res.candidate.note, "不需要");
  assert.equal(res.candidate.applied, undefined);
  await expectError(() => decideCandidate(dir, open[1]!.id, { action: "maybe" as "accept" }), "CANDIDATE_INVALID");
  assert.ok(!fs.existsSync(path.join(dir, "memory")));
  assert.ok(!fs.existsSync(path.join(dir, SOUL_DIRNAME)));
  assert.equal((await listCandidates(dir)).length, 1);
});

test("A-6 unknown ids and ambiguous prefixes are errors", async (t) => {
  const dir = makeIdentity(t);
  await expectError(() => decideCandidate(dir, "nope", { action: "reject" }), "CANDIDATE_NOT_FOUND");
  await expectError(() => getCandidate(dir, "zzz"), "CANDIDATE_NOT_FOUND");
  await ingest(dir, [memoryItem("用户住在杭州")]);
  const c = (await listCandidates(dir))[0]!;
  assert.equal((await getCandidate(dir, c.id.slice(0, 8))).id, c.id);
});

/* ------------------------------------------------------------------ */
/* A-7 敏感内容                                                        */
/* ------------------------------------------------------------------ */

test("A-7 secret-like text or quotes are dropped with SECRET_LIKE and never reach the store", async (t) => {
  const dir = makeIdentity(t);
  const secret = "sk-abcdefghijklmnopqrstuvwxyz0123456789";
  const r = await ingest(dir, [
    memoryItem(`用户的 key 是 ${secret}`),
    { kind: "memory", text: "用户泄露了 key", evidence: [{ quote: secret }] },
    { kind: "memory", text: "用户提供了 API key", evidence: [{ quote: Q_CITY }], reason: `password=${secret}` },
    { kind: "memory", text: "token: abc", evidence: [{ quote: Q_CITY }] },
    { kind: "memory", text: "f" .repeat(40), evidence: [{ quote: Q_CITY }] },
    memoryItem("用户住在杭州"),
  ]);
  assert.equal(r.added, 1, JSON.stringify(r.dropped));
  assert.deepEqual(r.dropped.map((d) => d.reason), ["SECRET_LIKE", "SECRET_LIKE", "SECRET_LIKE", "SECRET_LIKE", "SECRET_LIKE"]);
  assert.equal(loadCandidates(dir)[0]?.text, "用户住在杭州");
  assert.ok(!readStore(dir).join("\n").includes(secret));
  assert.ok(!fs.existsSync(path.join(dir, "memory")));
});

/* ------------------------------------------------------------------ */
/* A-8 CLI                                                             */
/* ------------------------------------------------------------------ */

test("A-8 candidates list / show / accept / reject / ingest via the CLI", async (t) => {
  const { home, dir } = makeHome(t);
  const items = JSON.stringify([
    memoryItem("用户住在杭州"),
    soulItem("回答先给结论再给理由"),
    memoryItem("not in transcript", "这句话不在记录里"),
  ]);

  const ing = runCli(home, ["candidates", "ingest", "nova", "--items", items, "--transcript", TRANSCRIPT, "--session", "s-9", "--json"]);
  assert.equal(ing.status, 0, ing.stderr);
  const ingJson = JSON.parse(ing.stdout) as { added: number; dropped: { index: number; reason: string }[] };
  assert.equal(ingJson.added, 2);
  assert.deepEqual(ingJson.dropped.map((d) => d.reason), ["EVIDENCE_MISMATCH"]);

  const list = runCli(home, ["candidates", "list", "nova", "--json"]);
  assert.equal(list.status, 0, list.stderr);
  const listed = (JSON.parse(list.stdout) as { candidates: { id: string; kind: string; status: string }[] }).candidates;
  assert.equal(listed.length, 2);
  const mem = listed.find((c) => c.kind === "memory")!;
  const soul = listed.find((c) => c.kind === "soul")!;

  const textList = runCli(home, ["candidates", "list", "nova", "--kind", "memory"]);
  assert.equal(textList.status, 0, textList.stderr);
  assert.match(textList.stdout, /^candidates: 1\n[0-9a-f-]{36}  open  memory  evidence=1  用户住在杭州\n$/);

  const show = runCli(home, ["candidate", "nova", soul.id]);
  assert.equal(show.status, 0, show.stderr);
  assert.match(show.stdout, new RegExp(`^candidate ${soul.id}\\n  status=open kind=soul`));

  const accept = runCli(home, ["candidates", "accept", "nova", mem.id, "--note", "ok", "--json"]);
  assert.equal(accept.status, 0, accept.stderr);
  assert.equal((JSON.parse(accept.stdout) as { candidate: { status: string } }).candidate.status, "accepted");
  assert.ok(fs.existsSync(path.join(dir, "memory", "local-memory.jsonl")));

  const reject = runCli(home, ["candidates", "reject", "nova", soul.id]);
  assert.equal(reject.status, 0, reject.stderr);
  assert.match(reject.stdout, /rejected/);

  const all = runCli(home, ["candidates", "list", "nova", "--all"]);
  assert.equal(all.status, 0, all.stderr);
  assert.equal(all.stdout.split("\n").filter((l) => l.includes("  ")).length, 2);

  const again = runCli(home, ["candidates", "accept", "nova", mem.id]);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /^CANDIDATE_ALREADY_DECIDED: /);

  const unknown = runCli(home, ["candidates", "accept", "nova", "deadbeef"]);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /^CANDIDATE_NOT_FOUND: /);

  const badOpt = runCli(home, ["candidates", "list", "nova", "--x"]);
  assert.equal(badOpt.status, 1);
  assert.match(badOpt.stderr, /^INVALID_ARGS: Unknown option: --x/);
});

test("A-8 candidates ingest reads items from a file / stdin; the envelope is validated", async (t) => {
  const { home } = makeHome(t);
  const itemsFile = path.join(home, "items.json");
  fs.writeFileSync(itemsFile, JSON.stringify({ candidates: [memoryItem("用户住在杭州")] }));
  const r = runCli(home, ["candidates", "ingest", "nova", "--items-file", itemsFile, "--transcript", TRANSCRIPT]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /candidates ingested: added=1 dropped=0/);

  const bad = runCli(home, ["candidates", "ingest", "nova", "--items", "{\"kind\":\"memory\"}", "--transcript", TRANSCRIPT]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /^CANDIDATE_INVALID: items must be an array/);

  const stdin = runCli(home, ["candidates", "ingest", "nova", "--items-file", "-", "--transcript", TRANSCRIPT, "--max-items", "5"], JSON.stringify([memoryItem("回答先结论")]));
  assert.equal(stdin.status, 0, stdin.stderr);
  assert.match(stdin.stdout, /added=1/);
});

test("A-8 `wakefile candidates --help` and the top-level usage list the subcommands", async () => {
  const out = await captureOutput(() => runCandidatesCli(["--help"]));
  assert.match(out.stdout, /candidates list <id\|path>/);
  assert.match(out.stdout, /candidates ingest <id\|path>/);
  const top = spawnSync(process.execPath, [CLI], { encoding: "utf8", timeout: 30000 });
  assert.match(top.stdout, /wakefile candidates list <id\|path>/);
  assert.match(top.stdout, /wakefile candidate <id\|path> <cid>|wakefile candidates show/);
});

test("A-8 define suggest verifies source=transcript evidence against --transcript", async (t) => {
  const { home } = makeHome(t);
  const evidence = JSON.stringify([
    { quote: Q_CONCLUSION, ref: "m3", source: "transcript" },
    { quote: Q_CITY, ref: "m5", source: "transcript" },
  ]);
  const ok = runCli(home, [
    "define", "suggest", "nova", "--author", "agent", "--text", "回答先给结论", "--evidence", evidence,
    "--transcript", TRANSCRIPT, "--json",
  ]);
  assert.equal(ok.status, 0, ok.stderr);
  const created = JSON.parse(ok.stdout) as { proposal: { evidence: { verified: boolean; source: string }[] } };
  assert.ok(created.proposal.evidence.every((e) => e.verified && e.source === "transcript"));

  // wrong ref -> rejected, no proposal written
  const wrong = JSON.stringify([
    { quote: Q_CONCLUSION, ref: "m1", source: "transcript" },
    { quote: Q_CITY, ref: "m5", source: "transcript" },
  ]);
  const bad = runCli(home, [
    "define", "suggest", "nova", "--author", "agent", "--text", "回答先给结论 2", "--evidence", wrong, "--transcript", TRANSCRIPT,
  ]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /^DEFINITION_PROPOSAL_INVALID: evidence\[0\] could not be verified against the transcript/);

  // transcript evidence without a transcript cannot be verified -> error
  const none = runCli(home, [
    "define", "suggest", "nova", "--author", "agent", "--text", "回答先给结论 3", "--evidence", evidence,
  ]);
  assert.equal(none.status, 1);
  assert.match(none.stderr, /^DEFINITION_PROPOSAL_INVALID: evidence\[0\] has source "transcript" but no transcript/);

  // --transcript-file - reads stdin
  const viaStdin = runCli(home, [
    "define", "suggest", "nova", "--author", "agent", "--text", "回答先给结论 4", "--evidence", evidence, "--transcript-file", "-", "--json",
  ], TRANSCRIPT);
  assert.equal(viaStdin.status, 0, viaStdin.stderr);
  assert.match(viaStdin.stdout, /"verified": true/);
});

/* ------------------------------------------------------------------ */
/* A-9 definition 候选走提案                                           */
/* ------------------------------------------------------------------ */

test("A-9 definition items become definition proposals, never candidates", async (t) => {
  const dir = makeIdentity(t);
  const r = await ingest(dir, [
    {
      kind: "definition",
      text: "助手应先给出结论，再给出理由。",
      reason: "用户明确要求",
      evidence: [
        { quote: Q_CONCLUSION, ref: "m3" },
        { quote: Q_EDITOR, ref: "m1" },
      ],
    },
    memoryItem("用户住在杭州"),
  ]);
  assert.equal(r.added, 1, JSON.stringify(r.dropped));
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0]!, /definition proposal [0-9a-f-]{36} created; it is not a candidate/);

  const proposals = listDefinitionProposals(dir).proposals;
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0]?.status, "open");
  assert.equal(proposals[0]?.author, "agent");
  assert.equal(proposals[0]?.text, "助手应先给出结论，再给出理由。");
  assert.ok(proposals[0]?.evidence.every((e) => e.verified && e.source === "transcript"));

  const stored = loadCandidates(dir);
  assert.equal(stored.length, 1);
  assert.equal(stored[0]?.kind, "memory");

  // the same definition again is a duplicate at the proposal layer
  const dup = await ingest(dir, [
    {
      kind: "definition",
      text: "助手应先给出结论，再给出理由。",
      evidence: [
        { quote: Q_CONCLUSION, ref: "m3" },
        { quote: Q_EDITOR, ref: "m1" },
      ],
    },
  ]);
  assert.equal(dup.added, 0);
  assert.equal(dup.warnings.length, 0);
  assert.equal(dup.dropped[0]?.reason, "DEFINITION_PROPOSAL_DUPLICATE");
  assert.equal(listDefinitionProposals(dir).proposals.length, 1);

  // a definition with a quote that is not in the transcript never becomes a proposal
  const miss = await ingest(dir, [
    { kind: "definition", text: "x", evidence: [{ quote: "不在记录里" }, { quote: Q_EDITOR }] },
  ]);
  assert.equal(miss.dropped[0]?.reason, "EVIDENCE_MISMATCH");
  assert.equal(listDefinitionProposals(dir).proposals.length, 1);
});

/* ------------------------------------------------------------------ */
/* A-10 损坏与 fail-closed                                             */
/* ------------------------------------------------------------------ */

test("A-10 a corrupt candidates.jsonl fails every read closed with CANDIDATE_INVALID (nothing ignored)", async (t) => {
  const dir = makeIdentity(t);
  const file = path.join(dir, CANDIDATES_FILENAME);

  writeFile(file, "{not json\n");
  await expectError(() => listCandidates(dir), "CANDIDATE_INVALID", /candidates\.jsonl line 1 is not valid JSON/);
  await expectError(() => getCandidate(dir, "x"), "CANDIDATE_INVALID", /line 1 is not valid JSON/);
  await expectError(() => decideCandidate(dir, "x", { action: "reject" }), "CANDIDATE_INVALID", /line 1 is not valid JSON/);
  await expectError(() => ingest(dir, [memoryItem("用户住在杭州")]), "CANDIDATE_INVALID", /line 1 is not valid JSON/);

  writeFile(file, JSON.stringify({ id: "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d11", at: "x", kind: "memory", author: "agent", text: "t", evidence: [], status: "open", decided_by: "user", origin: "distill" }) + "\n" +
    JSON.stringify({ id: "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d12", at: "2026-12-17T00:00:00.000Z", kind: "memory", author: "agent", text: "t", evidence: [{ quote: "q", source: "transcript", at: "2026-12-17T00:00:00.000Z", verified: true }], status: "open", decided_by: "user", origin: "distill", extra: 1 }) + "\n");
  await expectError(() => listCandidates(dir), "CANDIDATE_INVALID", /line 1: at must be an ISO-8601/);
  await expectError(() => listCandidates(dir), "CANDIDATE_INVALID", /line 1/);
  // the bad second line is reached once the first is fixed
  const lines = fs.readFileSync(file, "utf8").trim().split("\n");
  const first = JSON.parse(lines[0]!) as Record<string, unknown>;
  first.at = "2026-12-17T00:00:00.000Z";
  first.evidence = [{ quote: "q", source: "transcript", at: "2026-12-17T00:00:00.000Z", verified: true }];
  writeFile(file, JSON.stringify(first) + "\n" + lines[1] + "\n");
  await expectError(() => listCandidates(dir), "CANDIDATE_INVALID", /line 2 has unknown field: extra/);
});

test("A-10 CLI surfaces a corrupt store as exit 1 with the error code", async (t) => {
  const { home, dir } = makeHome(t);
  writeFile(path.join(dir, CANDIDATES_FILENAME), "[]\n");
  const r = runCli(home, ["candidates", "list", "nova"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^CANDIDATE_INVALID: candidates\.jsonl line 1 must be a JSON object\./);
});

test("A-10 accepted / rejected candidates round-trip through the store unchanged", async (t) => {
  const dir = makeIdentity(t);
  await ingest(dir, [memoryItem("用户住在杭州"), soulItem("回答先给结论再给理由")], { session: "s-1" });
  const open = await listCandidates(dir);
  await decideCandidate(dir, open[0]!.id, { action: "accept" });
  const rejected = await decideCandidate(dir, open[1]!.id, { action: "reject", note: "no" });
  const reloaded = loadCandidates(dir);
  assert.deepEqual(reloaded.find((c) => c.id === open[1]!.id), rejected.candidate);
  assert.equal(reloaded.find((c) => c.id === open[0]!.id)?.status, "accepted");
  assert.equal(reloaded.length, 2);
});

test("A-10 candidates are not part of the identity export; the versioned soul store is", async (t) => {
  const dir = makeIdentity(t);
  await ingest(dir, [soulItem("回答先给结论再给理由")]);
  const soul = (await listCandidates(dir))[0]!;
  await decideCandidate(dir, soul.id, { action: "accept" });
  const { exportIdentity } = await import("../src/export.js");
  const out = path.join(makeTmp(t), "pkg");
  const res = exportIdentity(dir, { outDir: out });
  const paths = res.manifest.files.map((f) => f.path);
  assert.ok(!paths.some((p) => p.includes("candidates.jsonl")), "candidates.jsonl 绝不应入包");
  assert.ok(paths.includes(`${SOUL_DIRNAME}/${SOUL_ACTIVE_FILENAME}`), "soul/active.json 应入包");
  assert.ok(paths.includes(`${SOUL_DIRNAME}/${SOUL_HISTORY_FILENAME}`), "soul/history.jsonl 应入包");
});
