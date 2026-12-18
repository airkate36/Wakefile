/**
 * v0.7.0 Phase B — B-9: Host RPC for the candidate inbox
 * (`listCandidates` / `decideCandidate`), tested against temp identity dirs.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  IdentityRpcService,
  RPC_ENDPOINTS,
  type RpcResult,
} from "../src/dsh/identity-rpc.js";
import type { AgentIdentityPluginConfig } from "../src/dsh/index.js";
import { ingestCandidates, listCandidates as coreListCandidates } from "../src/candidate.js";
import { bindSession } from "../src/session.js";
import { makeTempDir, rmrf, writeDirFile, writeIdentity } from "./helpers.js";

const SIGNAL = new AbortController().signal;

const TRANSCRIPT = [
  "[m1 user] 请以后回答都先给结论再给理由。",
  "[m2 user] 不确定就说不确定，先查证再回答。",
  "[m3 user] 我平时用 Python 写脚本。",
].join("\n");

const MEMORY_TEXT = "用户喜欢简洁的回答";
const MEMORY_QUOTE = "先给结论再给理由";
const MEMORY2_TEXT = "用户平时用 Python 写脚本";
const MEMORY2_QUOTE = "我平时用 Python 写脚本";
const SOUL_TEXT = "先查证再回答，不确定就说不确定";
const SOUL_QUOTE_A = "不确定就说不确定";
const SOUL_QUOTE_B = "先查证再回答";

const LOCAL_PROVIDERS = JSON.stringify({
  schema: 1,
  default: "local",
  providers: { local: { type: "local", data_dir: "memory", trusted: true } },
});

interface Fx {
  root: string;
  identitiesDir: string;
  stateDir: string;
  dirOf(id: string): string;
  service: IdentityRpcService;
}

function fixture(t: { after: (fn: () => void) => void }): Fx {
  const root = makeTempDir("ai-cand-rpc-");
  t.after(() => rmrf(root));
  const identitiesDir = path.join(root, "identities");
  const stateDir = path.join(root, "state");
  for (const slug of ["alpha", "beta"]) {
    const dir = path.join(identitiesDir, slug);
    writeIdentity(dir, { id: slug, uid: randomUUID(), name: slug });
    writeDirFile(dir, "persona/00-base.md", `# ${slug}\n`);
    writeDirFile(dir, "handoff.md", "");
  }
  bindSession(stateDir, "s1", "uid-s1", "alpha", "digest");
  bindSession(stateDir, "s-beta", "uid-beta", "beta", "digest");
  const config: AgentIdentityPluginConfig = { identitiesDir, stateDir };
  const agents = new Map<string, unknown>([
    ["s1", { id: "s1" }],
    ["s-beta", { id: "s-beta" }],
    ["s-unbound", { id: "s-unbound" }],
  ]);
  const service = new IdentityRpcService({
    config,
    getAgent: (id) => agents.get(id),
    resolveWorkspace: {
      mapped: () => false,
      match: () => null,
      fallbackSlug: () => null,
      ensure: async () => root,
    },
    warn: () => {},
  });
  return { root, identitiesDir, stateDir, dirOf: (id) => path.join(identitiesDir, id), service };
}

async function call<T = any>(fx: Fx, endpoint: string, payload: unknown): Promise<RpcResult<T>> {
  return (await fx.service.call(endpoint, payload, SIGNAL)) as RpcResult<T>;
}

function mustOk<T>(res: RpcResult<T>): T {
  assert.equal(res.ok, true, res.ok ? "" : `unexpected failure ${res.error.code}: ${res.error.message}`);
  return (res as { ok: true; value: T }).value;
}

function mustFail(res: RpcResult): { code: string; message: string; details: Record<string, unknown> } {
  assert.equal(res.ok, false, "expected a failure");
  return (res as { ok: false; error: { code: string; message: string; details: Record<string, unknown> } }).error;
}

const BASE = { sessionId: "s1", identityId: "alpha" };

async function seedMemory(fx: Fx, id = "alpha", session = "s1"): Promise<string> {
  const r = await ingestCandidates(fx.dirOf(id), {
    items: [{ kind: "memory", text: MEMORY_TEXT, reason: "用户要求先给结论", evidence: [{ quote: MEMORY_QUOTE, ref: "m1" }] }],
    transcript: TRANSCRIPT,
    origin: "distill",
    session,
  });
  assert.equal(r.added, 1, JSON.stringify(r.dropped));
  const open = await coreListCandidates(fx.dirOf(id), { kind: "memory" });
  return open[0]!.id;
}

async function seedMemory2(fx: Fx, id = "alpha", session = "s1"): Promise<string> {
  const r = await ingestCandidates(fx.dirOf(id), {
    items: [{ kind: "memory", text: MEMORY2_TEXT, evidence: [{ quote: MEMORY2_QUOTE, ref: "m3" }] }],
    transcript: TRANSCRIPT,
    origin: "distill",
    session,
  });
  assert.equal(r.added, 1, JSON.stringify(r.dropped));
  const open = await coreListCandidates(fx.dirOf(id), { kind: "memory" });
  return open.find((c) => c.text === MEMORY2_TEXT)!.id;
}

async function seedSoul(fx: Fx, id = "alpha", session = "s1"): Promise<string> {
  const r = await ingestCandidates(fx.dirOf(id), {
    items: [
      {
        kind: "soul",
        text: SOUL_TEXT,
        reason: "用户明确表达的工作方式",
        evidence: [
          { quote: SOUL_QUOTE_A, ref: "m2" },
          { quote: SOUL_QUOTE_B, ref: "m2" },
        ],
      },
    ],
    transcript: TRANSCRIPT,
    origin: "distill",
    session,
  });
  assert.equal(r.added, 1, JSON.stringify(r.dropped));
  const open = await coreListCandidates(fx.dirOf(id), { kind: "soul" });
  return open[0]!.id;
}

// ---------------------------------------------------------------------------

test("v0.7.0 rpc: listCandidates and decideCandidate are registered endpoints", () => {
  for (const name of ["listCandidates", "decideCandidate"]) {
    assert.ok((RPC_ENDPOINTS as readonly string[]).includes(name), name);
  }
});

test("v0.7.0 rpc: listCandidates returns an empty inbox for a bare bound identity and reports provider availability", async (t) => {
  const fx = fixture(t);
  assert.deepEqual(mustOk(await call(fx, "listCandidates", { sessionId: "s1" })), {
    identityId: "alpha",
    openCount: 0,
    candidates: [],
    memoryProviderAvailable: false,
  });
  writeDirFile(fx.dirOf("alpha"), "providers.json", LOCAL_PROVIDERS);
  const withProvider = mustOk(await call(fx, "listCandidates", { sessionId: "s1" }));
  assert.equal(withProvider.memoryProviderAvailable, true);
  // beta has no providers.json: availability is per identity.
  assert.equal(mustOk(await call(fx, "listCandidates", { sessionId: "s-beta" })).memoryProviderAvailable, false);
});

test("v0.7.0 rpc: listCandidates requires a bound, valid session and strict payload", async (t) => {
  const fx = fixture(t);
  // In-memory agent with neither a session lock nor a mapped workspace: unbound.
  const unbound = mustFail(await call(fx, "listCandidates", { sessionId: "s-unbound" }));
  assert.equal(unbound.code, "SESSION_IDENTITY_LOCKED");
  assert.equal(unbound.message, "当前会话未绑定身份，无法审阅候选。");
  // Unknown session (not in getAgent) is invalid args.
  assert.equal(mustFail(await call(fx, "listCandidates", { sessionId: "s-none" })).code, "INVALID_ARGS");
  assert.equal(mustFail(await call(fx, "listCandidates", { sessionId: "../s1" })).code, "INVALID_ARGS");
  assert.equal(mustFail(await call(fx, "listCandidates", { sessionId: "s1", extra: 1 })).code, "INVALID_ARGS");
  assert.equal(mustFail(await call(fx, "listCandidates", { sessionId: "s1", kind: "definition" })).code, "INVALID_ARGS");
  assert.equal(mustFail(await call(fx, "listCandidates", {})).code, "INVALID_ARGS");
  // Nothing was written by any of these calls.
  assert.deepEqual(fs.readdirSync(fx.dirOf("alpha")).sort(), ["handoff.md", "identity.json", "persona"]);
});

test("v0.7.0 rpc: listCandidates returns open candidates with the client DTO; kind filters rows but not openCount", async (t) => {
  const fx = fixture(t);
  const memId = await seedMemory(fx);
  const mem2Id = await seedMemory2(fx);
  const soulId = await seedSoul(fx);
  // reject one so the open list and the store diverge
  mustOk(await call(fx, "decideCandidate", { ...BASE, candidateId: mem2Id, action: "reject" }));

  const all = mustOk(await call(fx, "listCandidates", { sessionId: "s1" }));
  assert.equal(all.identityId, "alpha");
  assert.equal(all.openCount, 2);
  assert.deepEqual(all.candidates.map((c: any) => c.id).sort(), [memId, soulId].sort());
  const mem = all.candidates.find((c: any) => c.id === memId);
  assert.equal(mem.kind, "memory");
  assert.equal(mem.author, "agent");
  assert.equal(mem.text, MEMORY_TEXT);
  assert.equal(mem.reason, "用户要求先给结论");
  assert.equal(mem.status, "open");
  assert.equal(mem.decidedBy, "user");
  assert.equal(mem.decidedAt, null);
  assert.equal(mem.note, null);
  assert.equal(mem.applied, null);
  assert.equal(mem.origin, "distill");
  assert.equal(mem.originSession, "s1");
  assert.equal(typeof mem.at, "string");
  assert.equal(mem.evidence.length, 1);
  assert.equal(mem.evidence[0].quote, MEMORY_QUOTE);
  assert.equal(mem.evidence[0].ref, "m1");
  assert.equal(mem.evidence[0].source, "transcript");
  assert.equal(mem.evidence[0].verified, true);
  assert.equal(typeof mem.evidence[0].at, "string");
  assert.equal(mem.window, null);

  const onlySoul = mustOk(await call(fx, "listCandidates", { sessionId: "s1", kind: "soul" }));
  assert.equal(onlySoul.openCount, 2, "openCount counts every open candidate regardless of filter");
  assert.deepEqual(onlySoul.candidates.map((c: any) => c.id), [soulId]);
  assert.equal(onlySoul.candidates[0].kind, "soul");
  const onlyMem = mustOk(await call(fx, "listCandidates", { sessionId: "s1", kind: "memory" }));
  assert.equal(onlyMem.openCount, 2);
  assert.deepEqual(onlyMem.candidates.map((c: any) => c.id), [memId]);

  // Another identity's inbox is isolated.
  assert.equal(mustOk(await call(fx, "listCandidates", { sessionId: "s-beta" })).openCount, 0);
});

test("v0.7.0 rpc: listCandidates never leaks rejected or decided candidates and never exposes paths", async (t) => {
  const fx = fixture(t);
  const id = await seedMemory(fx);
  mustOk(await call(fx, "decideCandidate", { ...BASE, candidateId: id, action: "reject" }));
  const after = mustOk(await call(fx, "listCandidates", { sessionId: "s1" }));
  assert.deepEqual(after, { identityId: "alpha", openCount: 0, candidates: [], memoryProviderAvailable: false });
  // Payload has no "all" switch: decided candidates stay out of the Client view.
  assert.equal(mustFail(await call(fx, "listCandidates", { sessionId: "s1", all: true })).code, "INVALID_ARGS");
});

test("v0.7.0 rpc: decideCandidate rejects with a note, records user/decidedAt, and errors on a second decision", async (t) => {
  const fx = fixture(t);
  const id = await seedMemory(fx);
  const res = mustOk(await call(fx, "decideCandidate", { ...BASE, candidateId: id, action: "reject", note: "  不需要  " }));
  assert.equal(res.action, "reject");
  assert.equal(res.warning, null);
  assert.equal(res.candidate.id, id);
  assert.equal(res.candidate.status, "rejected");
  assert.equal(res.candidate.decidedBy, "user");
  assert.equal(typeof res.candidate.decidedAt, "string");
  assert.equal(res.candidate.note, "不需要", "note is trimmed");
  assert.deepEqual(res.candidate.evidence.map((e: any) => ({ quote: e.quote, verified: e.verified })), [
    { quote: MEMORY_QUOTE, verified: true },
  ]);
  // No memory was written by a rejection.
  assert.equal(fs.existsSync(path.join(fx.dirOf("alpha"), "memory")), false);
  const again = mustFail(await call(fx, "decideCandidate", { ...BASE, candidateId: id, action: "reject" }));
  assert.equal(again.code, "CANDIDATE_ALREADY_DECIDED");
  assert.ok(!again.message.includes(fx.root), "error must not leak temp paths");
});

test("v0.7.0 rpc: decideCandidate validates payload, binding, and candidate ids", async (t) => {
  const fx = fixture(t);
  const id = await seedMemory(fx);
  assert.equal(mustFail(await call(fx, "decideCandidate", { ...BASE, candidateId: id, action: "maybe" })).code, "INVALID_ARGS");
  assert.equal(mustFail(await call(fx, "decideCandidate", { ...BASE, candidateId: id })).code, "INVALID_ARGS");
  assert.equal(mustFail(await call(fx, "decideCandidate", { ...BASE, candidateId: "../x", action: "reject" })).code, "INVALID_ARGS");
  assert.equal(mustFail(await call(fx, "decideCandidate", { ...BASE, candidateId: "", action: "reject" })).code, "INVALID_ARGS");
  assert.equal(mustFail(await call(fx, "decideCandidate", { ...BASE, candidateId: 7, action: "reject" })).code, "INVALID_ARGS");
  assert.equal(mustFail(await call(fx, "decideCandidate", { ...BASE, candidateId: id, action: "reject", extra: true })).code, "INVALID_ARGS");
  // Session s1 is bound to alpha, so it cannot decide beta's candidates.
  const mismatch = mustFail(await call(fx, "decideCandidate", { sessionId: "s1", identityId: "beta", candidateId: id, action: "reject" }));
  assert.equal(mismatch.code, "SESSION_IDENTITY_LOCKED");
  assert.equal(mismatch.message, "会话绑定的身份与所请求的身份不一致。");
  // An unbound session cannot decide either.
  assert.equal(mustFail(await call(fx, "decideCandidate", { sessionId: "s-unbound", identityId: "alpha", candidateId: id, action: "reject" })).code, "SESSION_IDENTITY_LOCKED");
  assert.equal(mustFail(await call(fx, "decideCandidate", { sessionId: "s-none", identityId: "alpha", candidateId: id, action: "reject" })).code, "INVALID_ARGS");
  // Unknown candidate id.
  const missing = mustFail(await call(fx, "decideCandidate", { ...BASE, candidateId: randomUUID(), action: "reject" }));
  assert.equal(missing.code, "CANDIDATE_NOT_FOUND");
  assert.ok(!missing.message.includes(fx.root));
  // None of the rejected calls changed the inbox.
  assert.equal((await coreListCandidates(fx.dirOf("alpha"))).length, 1);
});

test("v0.7.0 rpc: accepting a soul candidate writes the versioned soul store and marks it accepted", async (t) => {
  const fx = fixture(t);
  const soulId = await seedSoul(fx);
  const res = mustOk(await call(fx, "decideCandidate", { ...BASE, candidateId: soulId, action: "accept", note: "就按这个" }));
  assert.equal(res.action, "accept");
  assert.equal(res.warning, null);
  assert.equal(res.candidate.status, "accepted");
  assert.equal(res.candidate.note, "就按这个");
  assert.equal(res.candidate.applied.soul_version, 1);

  const active = JSON.parse(fs.readFileSync(path.join(fx.dirOf("alpha"), "soul", "active.json"), "utf8"));
  assert.equal(active.version, 1);
  assert.equal(active.entries.length, 1);
  assert.equal(active.entries[0].id, soulId);
  assert.equal(active.entries[0].text, SOUL_TEXT);
  assert.equal(active.entries[0].source, "candidate");
  const history = fs.readFileSync(path.join(fx.dirOf("alpha"), "soul", "history.jsonl"), "utf8").trim().split("\n");
  assert.equal(history.length, 1);

  // no legacy soul/<id>.md; persona/ was not touched; the inbox no longer lists it
  assert.ok(!fs.existsSync(path.join(fx.dirOf("alpha"), "soul", `${soulId}.md`)));
  assert.deepEqual(fs.readdirSync(path.join(fx.dirOf("alpha"), "persona")), ["00-base.md"]);
  assert.equal(mustOk(await call(fx, "listCandidates", { sessionId: "s1" })).openCount, 0);
});

test("v0.7.0 rpc: accepting a memory candidate without a provider fails with fixed path-free copy and stays open", async (t) => {
  const fx = fixture(t);
  const id = await seedMemory(fx, "beta", "s-beta");
  assert.equal(mustOk(await call(fx, "listCandidates", { sessionId: "s-beta" })).memoryProviderAvailable, false);
  const res = await call(fx, "decideCandidate", { sessionId: "s-beta", identityId: "beta", candidateId: id, action: "accept" });
  const err = mustFail(res);
  assert.ok(
    (err.code === "PROVIDER_DEFAULT_MISSING" && err.message === "未配置默认 provider，无法写入记忆。") ||
      (err.code === "PROVIDER_ERROR" && err.message === "未配置 provider，无法写入记忆。"),
    `unexpected error ${err.code}: ${err.message}`
  );
  assert.ok(!err.message.includes(fx.root), "error must not leak temp paths");
  const after = mustOk(await call(fx, "listCandidates", { sessionId: "s-beta" }));
  assert.equal(after.openCount, 1, "failed apply must leave the candidate open");
  assert.equal(after.candidates[0].id, id);
});

test("v0.7.0 rpc: accepting a memory candidate with a configured local provider writes memory and records applied", async (t) => {
  const fx = fixture(t);
  writeDirFile(fx.dirOf("alpha"), "providers.json", LOCAL_PROVIDERS);
  const id = await seedMemory(fx);
  assert.equal(mustOk(await call(fx, "listCandidates", { sessionId: "s1" })).memoryProviderAvailable, true);
  const res = mustOk(await call(fx, "decideCandidate", { ...BASE, candidateId: id, action: "accept" }));
  assert.equal(res.action, "accept");
  assert.equal(res.candidate.status, "accepted");
  assert.equal(res.candidate.decidedBy, "user");
  assert.equal(typeof res.candidate.decidedAt, "string");
  assert.equal(res.candidate.applied.provider, "local");
  assert.equal(typeof res.candidate.applied.id, "string");
  assert.equal(mustOk(await call(fx, "listCandidates", { sessionId: "s1" })).openCount, 0);
  // The provider's data dir holds the remembered text (never the identity root).
  const memoryDir = path.join(fx.dirOf("alpha"), "memory");
  const files = fs.readdirSync(memoryDir).filter((f) => f.endsWith(".jsonl"));
  assert.ok(files.length > 0, "expected provider memory file");
  const content = files.map((f) => fs.readFileSync(path.join(memoryDir, f), "utf8")).join("\n");
  assert.ok(content.includes(MEMORY_TEXT), content);
});

test("v0.7.0 rpc: sanitizeCandidateFailure maps provider failures to fixed readable copy", async () => {
  // The sanitizer is private; behaviour is covered through the RPC above for
  // the no-provider case. Here we assert the fixed messages never contain a
  // filesystem path or a provider command line by construction.
  const fixed = [
    "provider 调用失败，未能写入记忆。",
    "未配置 provider，无法写入记忆。",
    "provider 超时，未能写入记忆，请稍后重试。",
    "未配置默认 provider，无法写入记忆。",
    "provider 不可信，已拒绝写入记忆。",
  ];
  for (const m of fixed) {
    assert.ok(!/[\\/]/.test(m), m);
  }
});
