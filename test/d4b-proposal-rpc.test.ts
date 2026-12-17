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
import {
  DEFINITION_PROPOSALS_FILENAME,
  suggestDefinitionProposal,
} from "../src/definition-proposal.js";
import {
  DEFINITION_HISTORY_FILENAME,
  loadDefinitionHistory,
  setDefinition,
} from "../src/definition.js";
import { makeTempDir, rmrf, writeDirFile, writeIdentity } from "./helpers.js";

// ---------------------------------------------------------------------------
// Fixture: isolated identitiesDir/stateDir under the OS temp dir (never the
// real ~/.agent-identity or a DSH profile).
// ---------------------------------------------------------------------------

const SIGNAL = new AbortController().signal;

const EVIDENCE = [
  { quote: "用户说：先查证再回答", ref: "m1", source: "chat" },
  { quote: "用户说：不确定就说不确定", source: "chat" },
];

interface Fx {
  root: string;
  identitiesDir: string;
  dirOf(id: string): string;
  service: IdentityRpcService;
}

function fixture(): Fx {
  const root = makeTempDir("ai-d4b-rpc-");
  const identitiesDir = path.join(root, "identities");
  const stateDir = path.join(root, "state");
  for (const slug of ["alpha", "beta"]) {
    const dir = path.join(identitiesDir, slug);
    writeIdentity(dir, { id: slug, uid: randomUUID(), name: slug });
    writeDirFile(dir, "persona/00-base.md", `# ${slug}\n`);
    writeDirFile(dir, "handoff.md", "");
  }
  const config: AgentIdentityPluginConfig = { identitiesDir, stateDir };
  const agents = new Map<string, unknown>([["s1", { id: "s1" }]]);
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
  return { root, identitiesDir, dirOf: (id) => path.join(identitiesDir, id), service };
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

async function suggest(fx: Fx, id: string, text: string, extra: { author?: "user" | "agent"; reason?: string } = {}): Promise<string> {
  const r = await suggestDefinitionProposal(fx.dirOf(id), {
    author: extra.author ?? "agent",
    text,
    evidence: EVIDENCE,
    ...(extra.reason !== undefined ? { reason: extra.reason } : {}),
  });
  return r.proposal.id;
}

const BASE = { sessionId: "s1", identityId: "alpha" };

// ---------------------------------------------------------------------------

test("d4b rpc: the three endpoints are registered", () => {
  for (const name of ["listDefinitionProposals", "getDefinitionProposal", "decideDefinitionProposal"]) {
    assert.ok((RPC_ENDPOINTS as readonly string[]).includes(name), name);
  }
});

test("d4b rpc: list returns open proposals with derived expired/openCount; all:true adds decided ones", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  assert.deepEqual(mustOk(await call(fx, "listDefinitionProposals", BASE)), {
    identityId: "alpha",
    currentVersion: 0,
    openCount: 0,
    proposals: [],
  });
  const p1 = await suggest(fx, "alpha", "定义 A", { reason: "理由 A" });
  const p2 = await suggest(fx, "alpha", "定义 B");
  mustOk(await call(fx, "decideDefinitionProposal", { ...BASE, proposalId: p2, action: "reject", note: "不要" }));
  const open = mustOk(await call(fx, "listDefinitionProposals", BASE));
  assert.equal(open.openCount, 1);
  assert.equal(open.proposals.length, 1);
  const item = open.proposals[0];
  assert.equal(item.id, p1);
  assert.equal(item.status, "open");
  assert.equal(item.expired, false);
  assert.equal(item.author, "agent");
  assert.equal(item.baseVersion, 0);
  assert.equal(item.text, "定义 A");
  assert.equal(item.reason, "理由 A");
  assert.equal(item.decidedBy, "user");
  assert.equal(item.decidedAt, null);
  assert.equal(item.note, null);
  assert.equal(item.appliedVersion, null);
  assert.equal(item.evidence.length, 2);
  assert.deepEqual(item.evidence[0], { quote: EVIDENCE[0]!.quote, ref: "m1", source: "chat", at: null, verified: false });
  assert.ok(!Number.isNaN(Date.parse(item.at)));
  const all = mustOk(await call(fx, "listDefinitionProposals", { ...BASE, all: true }));
  assert.equal(all.openCount, 1);
  assert.equal(all.proposals.length, 2);
  const rejected = all.proposals.find((p: any) => p.id === p2);
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.note, "不要");
  assert.ok(typeof rejected.decidedAt === "string");
  // another identity is untouched
  assert.equal(mustOk(await call(fx, "listDefinitionProposals", { ...BASE, identityId: "beta" })).openCount, 0);
  // a definition change expires the open proposal but keeps it listed
  await setDefinition(fx.dirOf("alpha"), { author: "user", expectVersion: 0, text: "手改" });
  const expired = mustOk(await call(fx, "listDefinitionProposals", BASE));
  assert.equal(expired.currentVersion, 1);
  assert.equal(expired.openCount, 1);
  assert.equal(expired.proposals[0].expired, true);
});

test("d4b rpc: get returns current definition, proposal, evidence and decidability", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  await setDefinition(fx.dirOf("alpha"), { author: "user", expectVersion: 0, text: "当前定义" });
  const pid = (await suggestDefinitionProposal(fx.dirOf("alpha"), { author: "agent", text: "提议定义", evidence: EVIDENCE })).proposal.id;
  const d = mustOk(await call(fx, "getDefinitionProposal", { ...BASE, proposalId: pid }));
  assert.equal(d.identityId, "alpha");
  assert.equal(d.currentVersion, 1);
  assert.equal(d.currentDefinition, "当前定义");
  assert.equal(d.proposal.id, pid);
  assert.equal(d.proposal.text, "提议定义");
  assert.equal(d.proposal.baseVersion, 1);
  assert.equal(d.proposal.evidence.every((e: any) => e.verified === false), true);
  assert.equal(d.canAccept, true);
  assert.equal(d.canReject, true);
  assert.equal(d.blockedReason, null);
  // unique id prefix works (D4a selectProposal)
  const byPrefix = mustOk(await call(fx, "getDefinitionProposal", { ...BASE, proposalId: pid.slice(0, 20) }));
  assert.equal(byPrefix.proposal.id, pid);
  // expire it
  await setDefinition(fx.dirOf("alpha"), { author: "user", expectVersion: 1, text: "又改了" });
  const e = mustOk(await call(fx, "getDefinitionProposal", { ...BASE, proposalId: pid }));
  assert.equal(e.proposal.expired, true);
  assert.equal(e.canAccept, false);
  assert.equal(e.canReject, true);
  assert.match(e.blockedReason, /重新提议/);
  assert.equal(e.currentDefinition, "又改了");
});

test("d4b rpc: accept applies the proposal text as version+1 with the proposal id in history, decided_by=user", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const dir = fx.dirOf("alpha");
  await setDefinition(dir, { author: "user", expectVersion: 0, text: "v1" });
  const pid = await suggest(fx, "alpha", "v2 来自提议");
  const res = mustOk(await call(fx, "decideDefinitionProposal", { ...BASE, proposalId: pid, action: "accept", note: "好" }));
  assert.equal(res.action, "accept");
  assert.equal(res.reconciled, false);
  assert.equal(res.currentVersion, 2);
  assert.equal(res.currentDefinition, "v2 来自提议");
  assert.equal(res.proposal.status, "accepted");
  assert.equal(res.proposal.decidedBy, "user");
  assert.equal(res.proposal.appliedVersion, 2);
  assert.equal(res.proposal.note, "好");
  const hist = loadDefinitionHistory(dir);
  assert.equal(hist.length, 2);
  const last = hist[1]!;
  assert.equal(last.version, 2);
  assert.equal(last.text, "v2 来自提议");
  assert.equal(last.author, "agent", "author stays the proposal's (self-declared) author");
  assert.ok((last.reason ?? "").includes(pid), "history reason carries the proposal id");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "identity.json"), "utf8")).definition, "v2 来自提议");
  // the same proposal cannot be decided again
  const again = mustFail(await call(fx, "decideDefinitionProposal", { ...BASE, proposalId: pid, action: "accept" }));
  assert.equal(again.code, "DEFINITION_PROPOSAL_INVALID");
  const rej = mustFail(await call(fx, "decideDefinitionProposal", { ...BASE, proposalId: pid, action: "reject" }));
  assert.equal(rej.code, "DEFINITION_PROPOSAL_INVALID");
  assert.equal(loadDefinitionHistory(dir).length, 2);
});

test("d4b rpc: reject marks the proposal rejected and never touches identity.json or history", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const dir = fx.dirOf("alpha");
  const pid = await suggest(fx, "alpha", "不会生效");
  const before = fs.readFileSync(path.join(dir, "identity.json"), "utf8");
  const res = mustOk(await call(fx, "decideDefinitionProposal", { ...BASE, proposalId: pid, action: "reject" }));
  assert.equal(res.action, "reject");
  assert.equal(res.proposal.status, "rejected");
  assert.equal(res.proposal.decidedBy, "user");
  assert.equal(res.currentVersion, 0);
  assert.equal(res.warning, null);
  assert.equal(fs.readFileSync(path.join(dir, "identity.json"), "utf8"), before);
  assert.equal(fs.existsSync(path.join(dir, DEFINITION_HISTORY_FILENAME)), false);
  const d = mustOk(await call(fx, "getDefinitionProposal", { ...BASE, proposalId: pid }));
  assert.equal(d.canAccept, false);
  assert.equal(d.canReject, false);
  assert.ok(d.blockedReason);
});

test("d4b rpc: accept of an expired proposal is refused with DEFINITION_VERSION_CONFLICT and writes nothing; reject still works", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const dir = fx.dirOf("alpha");
  const pid = await suggest(fx, "alpha", "旧基线提议");
  await setDefinition(dir, { author: "user", expectVersion: 0, text: "用户先改了" });
  const proposalsBefore = fs.readFileSync(path.join(dir, DEFINITION_PROPOSALS_FILENAME), "utf8");
  const err = mustFail(await call(fx, "decideDefinitionProposal", { ...BASE, proposalId: pid, action: "accept" }));
  assert.equal(err.code, "DEFINITION_VERSION_CONFLICT");
  assert.ok(err.message.length > 0);
  assert.equal(err.message.includes(fx.root), false);
  assert.equal(loadDefinitionHistory(dir).length, 1);
  assert.equal(fs.readFileSync(path.join(dir, DEFINITION_PROPOSALS_FILENAME), "utf8"), proposalsBefore);
  const ok = mustOk(await call(fx, "decideDefinitionProposal", { ...BASE, proposalId: pid, action: "reject" }));
  assert.equal(ok.proposal.status, "rejected");
  assert.equal(ok.currentDefinition, "用户先改了");
});

test("d4b rpc: accept reconciles a crash-interrupted apply without calling setDefinition twice", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const dir = fx.dirOf("alpha");
  const pid = await suggest(fx, "alpha", "崩溃前已写入");
  // Simulate: definition applied (reason carries the marker) but proposal still open.
  await setDefinition(dir, { author: "agent", expectVersion: 0, text: "崩溃前已写入", reason: `accepted proposal ${pid}` });
  const res = mustOk(await call(fx, "decideDefinitionProposal", { ...BASE, proposalId: pid, action: "accept" }));
  assert.equal(res.reconciled, true);
  assert.equal(res.proposal.status, "accepted");
  assert.equal(res.proposal.appliedVersion, 1);
  assert.equal(loadDefinitionHistory(dir).length, 1);
});

test("d4b rpc: malformed payloads, unknown ids/sessions and path-like values are rejected without writing", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const pid = await suggest(fx, "alpha", "x");
  const fileBefore = fs.readFileSync(path.join(fx.dirOf("alpha"), DEFINITION_PROPOSALS_FILENAME), "utf8");
  const good = { ...BASE, proposalId: pid };
  // v1.3.0: the global settings page can review an explicitly chosen identity
  // without a session; a path-like identityId is still rejected below.
  const globalList = mustOk(await call(fx, "listDefinitionProposals", { identityId: "alpha" }));
  assert.equal(globalList.identityId, "alpha");
  assert.equal(globalList.openCount, 1);
  const bad: Array<[string, unknown, string]> = [
    ["listDefinitionProposals", { sessionId: "nope", identityId: "alpha" }, "INVALID_ARGS"],
    ["listDefinitionProposals", { sessionId: "s1" }, "INVALID_ARGS"],
    ["listDefinitionProposals", { sessionId: "s1", identityId: "../alpha" }, "INVALID_ARGS"],
    ["listDefinitionProposals", { sessionId: "s1", identityId: "a/b" }, "INVALID_ARGS"],
    ["listDefinitionProposals", { ...BASE, all: "yes" }, "INVALID_ARGS"],
    ["listDefinitionProposals", { ...BASE, identityDir: fx.root }, "INVALID_ARGS"],
    ["listDefinitionProposals", { ...BASE, path: fx.root }, "INVALID_ARGS"],
    ["listDefinitionProposals", { sessionId: "s1", identityId: "ghost" }, "IDENTITY_MISSING"],
    ["getDefinitionProposal", { ...BASE }, "INVALID_ARGS"],
    ["getDefinitionProposal", { ...BASE, proposalId: "" }, "INVALID_ARGS"],
    ["getDefinitionProposal", { ...BASE, proposalId: 7 }, "INVALID_ARGS"],
    ["getDefinitionProposal", { ...BASE, proposalId: "../x" }, "INVALID_ARGS"],
    ["getDefinitionProposal", { ...BASE, proposalId: "a\\b" }, "INVALID_ARGS"],
    ["getDefinitionProposal", { ...BASE, proposalId: "x".repeat(129) }, "INVALID_ARGS"],
    ["getDefinitionProposal", { ...good, extra: 1 }, "INVALID_ARGS"],
    ["getDefinitionProposal", { ...BASE, proposalId: "ffffffff" }, "DEFINITION_PROPOSAL_NOT_FOUND"],
    ["decideDefinitionProposal", { ...good }, "INVALID_ARGS"],
    ["decideDefinitionProposal", { ...good, action: "approve" }, "INVALID_ARGS"],
    ["decideDefinitionProposal", { ...good, action: null }, "INVALID_ARGS"],
    ["decideDefinitionProposal", { ...good, action: "accept", note: 3 }, "INVALID_ARGS"],
    ["decideDefinitionProposal", { ...good, action: "accept", note: "n".repeat(2001) }, "INVALID_ARGS"],
    ["decideDefinitionProposal", { ...good, action: "accept", decidedBy: "agent" }, "INVALID_ARGS"],
    ["decideDefinitionProposal", { ...good, action: "accept", sessionId: "nope" }, "INVALID_ARGS"],
    ["decideDefinitionProposal", { ...BASE, proposalId: "ffffffff", action: "accept" }, "DEFINITION_PROPOSAL_NOT_FOUND"],
    ["decideDefinitionProposal", { ...BASE, proposalId: "ffffffff", action: "reject" }, "DEFINITION_PROPOSAL_NOT_FOUND"],
  ];
  for (const [endpoint, payload, code] of bad) {
    const err = mustFail(await call(fx, endpoint, payload));
    assert.equal(err.code, code, `${endpoint} ${JSON.stringify(payload)}: ${err.message}`);
    assert.ok(err.message.length > 0);
    assert.equal(err.message.includes(fx.root), false, "no filesystem path in error message");
  }
  // null payload and unknown endpoints
  assert.equal(mustFail(await fx.service.call("decideDefinitionProposal", null, SIGNAL)).code, "INVALID_ARGS");
  assert.equal(fs.readFileSync(path.join(fx.dirOf("alpha"), DEFINITION_PROPOSALS_FILENAME), "utf8"), fileBefore);
  assert.equal(fs.existsSync(path.join(fx.dirOf("alpha"), DEFINITION_HISTORY_FILENAME)), false);
});

test("d4b rpc: corrupt proposals file fails safely (DEFINITION_INVALID, no path) and does not break other reads or the definition", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const dir = fx.dirOf("alpha");
  await setDefinition(dir, { author: "user", expectVersion: 0, text: "完好定义" });
  fs.writeFileSync(path.join(dir, DEFINITION_PROPOSALS_FILENAME), "{not json\n", "utf8");
  const calls: Array<[string, unknown]> = [
    ["listDefinitionProposals", BASE],
    ["listDefinitionProposals", { ...BASE, all: true }],
    ["getDefinitionProposal", { ...BASE, proposalId: "abc" }],
    ["decideDefinitionProposal", { ...BASE, proposalId: "abc", action: "accept" }],
    ["decideDefinitionProposal", { ...BASE, proposalId: "abc", action: "reject" }],
  ];
  for (const [endpoint, payload] of calls) {
    const err = mustFail(await call(fx, endpoint, payload));
    assert.equal(err.code, "DEFINITION_INVALID", endpoint);
    assert.equal(err.message.includes(fx.root), false);
    assert.equal(/definition-proposals|line 1/.test(err.message), false, "fixed copy only");
  }
  // definition and other identities remain intact and usable
  assert.equal(loadDefinitionHistory(dir).length, 1);
  assert.equal(mustOk(await call(fx, "state", { sessionId: "s1" })).identities.items.find((i: any) => i.id === "alpha").definition, "完好定义");
  assert.equal(mustOk(await call(fx, "listDefinitionProposals", { ...BASE, identityId: "beta" })).openCount, 0);
  // a corrupt proposal never changes the definition even if the user keeps clicking
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "identity.json"), "utf8")).definition, "完好定义");
});

test("d4b rpc: a corrupt definition history is reported as DEFINITION_INVALID without a path", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const dir = fx.dirOf("alpha");
  const pid = await suggest(fx, "alpha", "x");
  fs.writeFileSync(path.join(dir, DEFINITION_HISTORY_FILENAME), "{broken\n", "utf8");
  for (const [endpoint, payload] of [
    ["listDefinitionProposals", BASE],
    ["getDefinitionProposal", { ...BASE, proposalId: pid }],
    ["decideDefinitionProposal", { ...BASE, proposalId: pid, action: "accept" }],
  ] as Array<[string, unknown]>) {
    const err = mustFail(await call(fx, endpoint, payload));
    assert.equal(err.code, "DEFINITION_INVALID", endpoint);
    assert.equal(err.message.includes(fx.root), false);
  }
});
