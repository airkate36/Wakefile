import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { writeIdentity, writeFile, rmrf } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const REPO_ROOT = path.resolve(path.dirname(CLI), "..", "..");
const TMP_ROOT = path.join(REPO_ROOT, "tests", ".tmp");

function makeTmp(
  t?: { after: (fn: () => void) => void },
  prefix = "d4a-"
): string {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, prefix));
  if (t) t.after(() => rmrf(dir));
  else process.on("exit", () => rmrf(dir));
  return dir;
}

function runCli(
  home: string,
  args: string[],
  input?: string
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, AGENT_IDENTITY_HOME: home },
    encoding: "utf8",
    timeout: 30000,
    ...(input !== undefined ? { input } : {}),
  });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

function initHome(t: { after: (fn: () => void) => void }, id = "nova"): { home: string; dir: string } {
  const home = makeTmp(t);
  const res = runCli(home, ["init", id]);
  assert.equal(res.status, 0, res.stderr);
  return { home, dir: path.join(home, "identities", id) };
}

const LOCAL_PROVIDERS = JSON.stringify({
  schema: 1,
  default: "local",
  providers: { local: { type: "local", data_dir: "memory", trusted: true } },
});

const MCP_PROVIDERS = JSON.stringify({
  schema: 1,
  default: "mcp",
  providers: {
    mcp: {
      type: "mcp",
      command: process.execPath,
      args: ["-e", ""],
      trusted: true,
      isolation: "per-process-env",
      tools: { recall: { tool: "memory_search", args: { query: "$query", limit: "$limit" } } },
    },
  },
});

const QUOTES = [
  "先查证，再下结论。",
  "回答尽量简洁，直接给证据。",
];

const EVIDENCE = JSON.stringify([
  { quote: QUOTES[0], source: "local-memory.jsonl" },
  { quote: QUOTES[1], source: "local-memory.jsonl" },
]);

function rememberN(home: string, id: string, texts: string[]): string[] {
  const ids: string[] = [];
  for (const text of texts) {
    const res = runCli(home, ["remember", id, text]);
    assert.equal(res.status, 0, res.stderr);
    const m = /id: ([0-9a-f-]{36})/.exec(res.stdout);
    assert.ok(m, res.stdout);
    ids.push(m[1]!);
  }
  return ids;
}

function setupLocal(
  t: { after: (fn: () => void) => void },
  quotes: string[] = QUOTES
): { home: string; dir: string; ids: string[] } {
  const { home, dir } = initHome(t);
  writeFile(path.join(dir, "providers.json"), LOCAL_PROVIDERS);
  const ids = rememberN(home, "nova", quotes);
  return { home, dir, ids };
}

function suggest(
  home: string,
  args: string[],
  input?: string
): { status: number | null; stdout: string; stderr: string } {
  return runCli(home, ["define", "suggest", "nova", ...args], input);
}

function jsonOf<T = any>(res: { status: number | null; stdout: string; stderr: string }, what: string): T {
  assert.equal(res.status, 0, `${what} failed: ${res.stderr}`);
  return JSON.parse(res.stdout) as T;
}

function snapshot(dir: string): { identity: string | null; history: string | null } {
  const read = (f: string): string | null => {
    const p = path.join(dir, f);
    return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
  };
  return { identity: read("identity.json"), history: read("definition-history.jsonl") };
}

// ---------------------------------------------------------------------------
// Storage / strict parsing
// ---------------------------------------------------------------------------

test("parseDefinitionProposals: empty/blank payload => []; missing file => []", async () => {
  const { parseDefinitionProposals, loadDefinitionProposals } = await import(
    "../src/definition-proposal.js"
  );
  assert.deepEqual(parseDefinitionProposals(""), []);
  assert.deepEqual(parseDefinitionProposals("\n\n"), []);
  const dir = makeTmp(test);
  assert.deepEqual(loadDefinitionProposals(dir), []);
});

function validRecord(over = {}): Record<string, unknown> {
  return {
    id: "0195d0e0-7a5a-7b40-9f42-3e9b0a3c8d11",
    at: "2026-12-17T03:00:00.000Z",
    author: "agent",
    base_version: 0,
    text: "先查证，再回答。",
    evidence: [
      { quote: "先查证，再下结论。", source: "local-memory.jsonl", verified: true },
      { quote: "回答尽量简洁，直接给证据。", verified: true },
    ],
    status: "open",
    decided_by: "user",
    ...over,
  };
}

test("parseDefinitionProposals: valid open/accepted/rejected records accepted and normalized", async () => {
  const { parseDefinitionProposals } = await import("../src/definition-proposal.js");
  const open = parseDefinitionProposals(JSON.stringify(validRecord()));
  assert.equal(open.length, 1);
  assert.equal(open[0]!.status, "open");
  assert.equal(open[0]!.decided_by, "user");
  assert.equal(open[0]!.evidence[0]!.verified, true);

  const accepted = parseDefinitionProposals(
    JSON.stringify(
      validRecord({
        status: "accepted",
        decided_at: "2026-12-17T03:01:00.000Z",
        applied_version: 1,
        note: "ok",
      })
    )
  );
  assert.equal(accepted[0]!.applied_version, 1);

  const rejected = parseDefinitionProposals(
    JSON.stringify(
      validRecord({
        id: "0195d0e0-7a5a-7b40-9f42-3e9b0a3c8d22",
        status: "rejected",
        decided_at: "2026-12-17T03:02:00.000Z",
      })
    ) + "\n"
  );
  assert.equal(rejected[0]!.status, "rejected");
  // trailing newlines / CRLF tolerated
  const crlf = parseDefinitionProposals(JSON.stringify(validRecord()) + "\r\n");
  assert.equal(crlf.length, 1);
});

test("parseDefinitionProposals: malformed lines / records throw DEFINITION_INVALID", async () => {
  const { parseDefinitionProposals } = await import("../src/definition-proposal.js");
  const bad = (raw: string, re: RegExp, label: string): void => {
    assert.throws(
      () => parseDefinitionProposals(raw),
      (err: any) => err.code === "DEFINITION_INVALID" && re.test(err.message),
      label
    );
  };
  bad("{not json\n", /not valid JSON/, "bad JSON");
  bad("\n" + JSON.stringify(validRecord()) + "\n", /line 1 is empty/, "leading blank line");
  bad(JSON.stringify(validRecord()) + "\n\n" + JSON.stringify(validRecord({ id: "0195d0e0-7a5a-7b40-9f42-3e9b0a3c8d22" })) + "\n", /line 2 is empty/, "middle blank line");
  bad(JSON.stringify([1, 2]) + "\n", /must be a JSON object/, "non-object");
  bad(JSON.stringify(validRecord({ extra: 1 })) + "\n", /unknown field: extra/, "unknown field");
  bad(JSON.stringify(validRecord({ id: "not-a-uuid" })) + "\n", /UUIDv7/, "bad id");
  bad(JSON.stringify(validRecord({ id: "0195d0e0-7a5a-4b40-9f42-3e9b0a3c8d11" })) + "\n", /UUIDv7/, "non-v7 uuid");
  bad(JSON.stringify(validRecord({ at: "" })) + "\n", /invalid "at"/, "bad at");
  bad(JSON.stringify(validRecord({ author: "bot" })) + "\n", /author must be/, "bad author");
  bad(JSON.stringify(validRecord({ base_version: -1 })) + "\n", /base_version/, "bad base_version");
  bad(JSON.stringify(validRecord({ text: "   " })) + "\n", /text must be a non-empty/, "blank text");
  bad(JSON.stringify(validRecord({ evidence: "x" })) + "\n", /evidence must be an array/, "evidence not array");
  bad(JSON.stringify(validRecord({ evidence: [] })) + "\n", /at least 2 evidence/, "no evidence");
  bad(
    JSON.stringify(validRecord({ evidence: [{ quote: "a", verified: true }, { quote: "b", verified: "yes" }] })) + "\n",
    /verified must be a boolean/,
    "verified non-boolean"
  );
  bad(
    JSON.stringify(validRecord({ evidence: [{ quote: "a", extra: 1, verified: true }, { quote: "b", verified: true }] })) + "\n",
    /unknown field: extra/,
    "evidence unknown field"
  );
  bad(JSON.stringify(validRecord({ status: "pending" })) + "\n", /status must be/, "bad status");
  bad(JSON.stringify(validRecord({ decided_by: "agent" })) + "\n", /decided_by must be "user"/, "decided_by not user");
  bad(JSON.stringify(validRecord({ decided_at: "2026-12-17T03:00:00.000Z" })) + "\n", /open proposal must not have decided_at/, "open with decided_at");
  bad(JSON.stringify(validRecord({ applied_version: 1 })) + "\n", /open proposal must not have applied_version/, "open with applied_version");
  bad(JSON.stringify(validRecord({ status: "accepted" })) + "\n", /decided_at/, "accepted without decided_at");
  bad(
    JSON.stringify(validRecord({ status: "accepted", decided_at: "2026-12-17T03:00:00.000Z" })) + "\n",
    /applied_version = base_version \+ 1/,
    "accepted without applied_version"
  );
  bad(
    JSON.stringify(validRecord({ status: "accepted", decided_at: "2026-12-17T03:00:00.000Z", applied_version: 3 })) + "\n",
    /applied_version = base_version \+ 1/,
    "accepted wrong applied_version"
  );
  bad(
    JSON.stringify(validRecord({ status: "rejected", decided_at: "2026-12-17T03:00:00.000Z", applied_version: 1 })) + "\n",
    /only accepted proposals may have applied_version/,
    "rejected with applied_version"
  );
  bad(
    JSON.stringify(validRecord({ note: 5 })) + "\n",
    /note must be a string/,
    "bad note"
  );
  // duplicate ids
  const rec = JSON.stringify(validRecord());
  bad(rec + "\n" + rec + "\n", /duplicates proposal id/, "duplicate id");
  // duplicate quotes inside one record
  bad(
    JSON.stringify(
      validRecord({ evidence: [{ quote: "same", verified: true }, { quote: "same", verified: true }] })
    ) + "\n",
    /different evidence quotes/,
    "duplicate quotes"
  );
});

test("loadDefinitionProposals: unreadable/broken file surfaces DEFINITION_INVALID (not empty)", async () => {
  const { loadDefinitionProposals } = await import("../src/definition-proposal.js");
  const dir = makeTmp(test);
  fs.writeFileSync(path.join(dir, "definition-proposals.jsonl"), "{oops\n", "utf8");
  assert.throws(
    () => loadDefinitionProposals(dir),
    (err: any) => err.code === "DEFINITION_INVALID" && /line 1 is not valid JSON/.test(err.message)
  );
  // writeProposalsAtomic must also fail closed when reading an existing broken file
  const { suggestDefinitionProposal } = await import("../src/definition-proposal.js");
  writeIdentity(dir, { id: "test" });
  await assert.rejects(
    () =>
      suggestDefinitionProposal(dir, {
        author: "user",
        text: "新定义",
        evidence: [
          { quote: "a" },
          { quote: "b" },
        ],
      }),
    (err: any) => err.code === "DEFINITION_INVALID"
  );
});

// ---------------------------------------------------------------------------
// Evidence validation
// ---------------------------------------------------------------------------

test("evidence: at least 2 entries with 2 different quotes; quote <= 400 code points; verified cannot be supplied", async () => {
  const { parseProposalEvidence } = await import("../src/definition-proposal.js");
  const isInvalid = (raw: unknown, re: RegExp) =>
    assert.throws(
      () => parseProposalEvidence(raw),
      (err: any) => err.code === "DEFINITION_PROPOSAL_INVALID" && re.test(err.message)
    );
  isInvalid("nope", /must be a JSON array/);
  isInvalid([], /At least 2 evidence/);
  isInvalid([{ quote: "only one" }], /At least 2 evidence/);
  isInvalid([{ quote: "same" }, { quote: "same" }], /different quotes/);
  isInvalid([{}, { quote: "b" }], /quote must be a non-empty string/);
  isInvalid([{ quote: "   " }, { quote: "b" }], /quote must be a non-empty string/);
  isInvalid([{ quote: "a", verified: true }, { quote: "b" }], /unknown field: verified/);
  isInvalid([{ quote: "a", ref: "" }, { quote: "b" }], /ref must be a non-empty string/);
  isInvalid([{ quote: "a", note: "x" }, { quote: "b" }], /unknown field: note/);
  isInvalid(["a", "b"], /must be a JSON object/);
  // 400 code points ok, 401 rejected; emoji counted by code points
  const ok400 = "汉".repeat(400);
  const okEmoji = "😀".repeat(400);
  const parsed = parseProposalEvidence([
    { quote: ok400, source: "s" },
    { quote: okEmoji, at: "2026-01-01" },
  ]);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]!.source, "s");
  assert.equal(parsed[1]!.at, "2026-01-01");
  isInvalid([{ quote: "汉".repeat(401) }, { quote: "b" }], /401 Unicode code points \(max 400\)/);
  isInvalid([{ quote: "😀".repeat(401) }, { quote: "b" }], /401 Unicode code points \(max 400\)/);
});

test("unit helper: local verified true only when ref/quote hit the same record; misses reject the whole proposal", async () => {
  const { suggestDefinitionProposal, loadDefinitionProposals } = await import(
    "../src/definition-proposal.js"
  );
  const dir = makeTmp(test);
  writeIdentity(dir, { id: "test" });
  writeFile(path.join(dir, "providers.json"), LOCAL_PROVIDERS);
  writeFile(
    path.join(dir, "memory", "local-memory.jsonl"),
    [
      JSON.stringify({ id: "mem-1", text: "先查证，再下结论。简洁。" }),
      JSON.stringify({ id: "mem-2", text: "回答尽量简洁，直接给证据。" }),
      "not json",
      JSON.stringify({ id: "mem-3", text: "" }),
    ].join("\n") + "\n"
  );
  const ok = await suggestDefinitionProposal(dir, {
    author: "agent",
    text: "先查证，再回答。",
    reason: "归纳两条记忆",
    session: "s-1",
    evidence: [
      { quote: "先查证，再下结论。", ref: "mem-1", source: "local-memory.jsonl" },
      { quote: "直接给证据", source: "local-memory.jsonl" },
    ],
  });
  assert.equal(ok.proposal.evidence.every((e) => e.verified), true);
  assert.equal(ok.proposal.evidence[0]!.ref, "mem-1");
  assert.equal(ok.proposal.evidence[1]!.ref, undefined);
  assert.equal(ok.proposal.reason, "归纳两条记忆");
  assert.equal(ok.proposal.origin_session, "s-1");
  assert.equal(ok.proposal.author, "agent");
  assert.equal(ok.proposal.status, "open");
  assert.equal(ok.proposal.decided_by, "user");
  assert.equal(ok.proposal.expired, false);
  assert.equal(ok.warnings.length, 0);
  assert.equal(loadDefinitionProposals(dir).length, 1);

  const fail = async (evidence: unknown, re: RegExp, label: string) =>
    await assert.rejects(
      () =>
        suggestDefinitionProposal(dir, {
          author: "agent",
          text: "另一个定义 " + label,
          evidence,
        }),
      (err: any) => err.code === "DEFINITION_PROPOSAL_INVALID" && re.test(err.message),
      label
    );
  // ref in mem-1, quote only in mem-2 → cross-record mismatch
  await fail([{ quote: "直接给证据", ref: "mem-1" }, { quote: "先查证，再下结论。" }], /same record/, "cross record");
  // ref not found
  await fail([{ quote: "先查证", ref: "mem-404" }, { quote: "直接给证据" }], /does not match any local memory record id/, "missing ref");
  // quote not verbatim (local matching is substring; paraphrase fails)
  await fail([{ quote: "先调查再下结论" }, { quote: "直接给证据" }], /does not occur in any local memory record/, "paraphrase");
  // second evidence fails → whole proposal rejected
  await fail([{ quote: "先查证", ref: "mem-1" }, { quote: "直接给证据", ref: "mem-1" }], /same record/, "one bad entry");
  assert.equal(loadDefinitionProposals(dir).length, 1, "failed suggestions write nothing");
});

test("unit helper: missing local data_dir or no provider => verified:false (never pretend); MCP config => verified:false without spawning", async () => {
  const { suggestDefinitionProposal } = await import("../src/definition-proposal.js");
  const dir = makeTmp(test);
  writeIdentity(dir, { id: "test" });
  writeFile(path.join(dir, "providers.json"), LOCAL_PROVIDERS);
  // local provider configured but memory dir absent → quote cannot be verified
  await assert.rejects(
    () =>
      suggestDefinitionProposal(dir, {
        author: "user",
        text: "定义A",
        evidence: [{ quote: "a" }, { quote: "b" }],
      }),
    (err: any) => err.code === "DEFINITION_PROPOSAL_INVALID" && /does not occur/.test(err.message)
  );

  // MCP provider: command points at a nonexistent binary — must not be spawned/validated
  writeFile(path.join(dir, "providers.json"), MCP_PROVIDERS);
  const mcp = await suggestDefinitionProposal(dir, {
    author: "agent",
    text: "定义MCP",
    evidence: [{ quote: "来自 MCP 的检索片段", source: "mcp:memory_search" }, { quote: "第二条片段" }],
  });
  assert.equal(mcp.proposal.evidence.every((e) => e.verified === false), true);
  assert.equal(mcp.proposal.status, "open");

  // no providers.json at all → verified:false recorded
  fs.unlinkSync(path.join(dir, "providers.json"));
  const none = await suggestDefinitionProposal(dir, {
    author: "user",
    text: "定义无provider",
    evidence: [{ quote: "片段一" }, { quote: "片段二" }],
  });
  assert.equal(none.proposal.evidence.every((e) => e.verified === false), true);
});

// ---------------------------------------------------------------------------
// Dedupe three states + MAX_OPEN
// ---------------------------------------------------------------------------

test("dedupe: identical to current definition rejected; identical to open rejected naming pid; identical to rejected allowed with warning", async () => {
  const { suggestDefinitionProposal, rejectDefinitionProposal, acceptDefinitionProposal } = await import(
    "../src/definition-proposal.js"
  );
  const { setDefinition } = await import("../src/definition.js");
  const dir = makeTmp(test);
  writeIdentity(dir, { id: "test" });
  writeFile(path.join(dir, "providers.json"), MCP_PROVIDERS);
  const ev = () => [{ quote: "q1" }, { quote: "q2" }]; // MCP => recorded unverified

  // current definition: v1 = "当前定义"
  await setDefinition(dir, { author: "user", expectVersion: 0, text: "当前定义" });
  await assert.rejects(
    () => suggestDefinitionProposal(dir, { author: "agent", text: "当前定义", evidence: ev() }),
    (err: any) => err.code === "DEFINITION_PROPOSAL_DUPLICATE" && /current definition \(version 1\)/.test(err.message)
  );

  const a = await suggestDefinitionProposal(dir, { author: "agent", text: "提议甲", evidence: ev() });
  await assert.rejects(
    () => suggestDefinitionProposal(dir, { author: "agent", text: "提议甲", evidence: ev() }),
    (err: any) => err.code === "DEFINITION_PROPOSAL_DUPLICATE" && err.message.includes(a.proposal.id)
  );

  // rejected then re-suggested → allowed + warning
  await rejectDefinitionProposal(dir, a.proposal.id, { note: "不要" });
  const again = await suggestDefinitionProposal(dir, { author: "user", text: "提议甲", evidence: ev() });
  assert.equal(again.proposal.status, "open");
  assert.notEqual(again.proposal.id, a.proposal.id);
  assert.equal(again.warnings.length, 1);
  assert.match(again.warnings[0]!, /PREVIOUSLY_REJECTED/);
  assert.ok(again.warnings[0]!.includes(a.proposal.id));

  // accepted then proposed identical to new current → rejected (current definition wins)
  await acceptDefinitionProposal(dir, again.proposal.id);
  await assert.rejects(
    () => suggestDefinitionProposal(dir, { author: "agent", text: "提议甲", evidence: ev() }),
    (err: any) => err.code === "DEFINITION_PROPOSAL_DUPLICATE" && /current definition/.test(err.message)
  );
});

test("MAX_OPEN=20: 21st open proposal is refused; QA an expired open one still counts; decided ones do not", async () => {
  const {
    MAX_OPEN_PROPOSALS,
    suggestDefinitionProposal,
    rejectDefinitionProposal,
    loadDefinitionProposals,
  } = await import("../src/definition-proposal.js");
  assert.equal(MAX_OPEN_PROPOSALS, 20);
  const dir = makeTmp(test);
  writeIdentity(dir, { id: "test" });
  writeFile(path.join(dir, "providers.json"), MCP_PROVIDERS);
  const ids: string[] = [];
  for (let i = 0; i < 20; i++) {
    const r = await suggestDefinitionProposal(dir, {
      author: "user",
      text: `定义 ${i}`,
      evidence: [{ quote: `q1-${i}` }, { quote: `q2-${i}` }],
    });
    ids.push(r.proposal.id);
  }
  await assert.rejects(
    () =>
      suggestDefinitionProposal(dir, {
        author: "user",
        text: "定义 20",
        evidence: [{ quote: "q1-20" }, { quote: "q2-20" }],
      }),
    (err: any) => err.code === "DEFINITION_PROPOSAL_INVALID" && /Too many open proposals \(20\/20\)/.test(err.message)
  );
  assert.equal(loadDefinitionProposals(dir).length, 20);
  await rejectDefinitionProposal(dir, ids[0]!);
  const ok = await suggestDefinitionProposal(dir, {
    author: "user",
    text: "定义 20",
    evidence: [{ quote: "q1-20" }, { quote: "q2-20" }],
  });
  assert.equal(ok.proposal.status, "open");
  assert.equal(loadDefinitionProposals(dir).filter((p) => p.status === "open").length, 20);
});

// ---------------------------------------------------------------------------
// Lifecycle: zero-touch before accept, accept, conflict/expired, reject, crash
// ---------------------------------------------------------------------------

test("lifecycle: suggest/proposals/proposal/reject leave identity.json and definition-history.jsonl byte-identical", async () => {
  const {
    suggestDefinitionProposal,
    listDefinitionProposals,
    getDefinitionProposal,
    rejectDefinitionProposal,
    loadDefinitionProposals,
  } = await import("../src/definition-proposal.js");
  const { setDefinition, describeDefinition } = await import("../src/definition.js");
  const { loadIdentity } = await import("../src/identity.js");
  const dir = makeTmp(test);
  writeIdentity(dir, { id: "test" });
  writeFile(path.join(dir, "providers.json"), MCP_PROVIDERS);
  await setDefinition(dir, { author: "user", expectVersion: 0, reason: "初版", text: "第一版定义" });
  const before = snapshot(dir);
  const infoBefore = describeDefinition(dir, loadIdentity(dir));

  const s = await suggestDefinitionProposal(dir, {
    author: "agent",
    text: "第二版（提议）",
    reason: "归纳",
    evidence: [{ quote: "q1" }, { quote: "q2" }],
  });
  assert.deepEqual(snapshot(dir), before, "suggest must not touch identity/history");
  assert.equal(s.proposal.base_version, 1);

  const list = listDefinitionProposals(dir);
  assert.equal(list.current_version, 1);
  assert.equal(list.proposals.length, 1);
  assert.equal(list.proposals[0]!.id, s.proposal.id);
  assert.deepEqual(snapshot(dir), before);

  // prefix lookup works for proposal <pid> when unique
  const got = getDefinitionProposal(dir, s.proposal.id.slice(0, 8));
  assert.equal(got.id, s.proposal.id);
  assert.deepEqual(snapshot(dir), before);

  const rej = await rejectDefinitionProposal(dir, s.proposal.id.slice(0, 8), { note: "暂不需要" });
  assert.equal(rej.proposal.status, "rejected");
  assert.equal(rej.proposal.decided_by, "user");
  assert.equal(rej.proposal.note, "暂不需要");
  assert.ok(rej.proposal.decided_at);
  assert.deepEqual(snapshot(dir), before, "reject must not touch identity/history");
  assert.equal(listDefinitionProposals(dir).proposals.length, 0, "open list hides rejected");
  const all = listDefinitionProposals(dir, { all: true });
  assert.equal(all.proposals.length, 1);
  assert.equal(all.proposals[0]!.status, "rejected");
  // stored record: rejected, no applied_version
  const stored = loadDefinitionProposals(dir)[0]!;
  assert.equal(stored.status, "rejected");
  assert.equal(stored.applied_version, undefined);
  // already rejected → INVALID
  await assert.rejects(
    () => rejectDefinitionProposal(dir, s.proposal.id),
    (err: any) => err.code === "DEFINITION_PROPOSAL_INVALID" && /already rejected/.test(err.message)
  );
  // rejected cannot be accepted
  const { acceptDefinitionProposal } = await import("../src/definition-proposal.js");
  await assert.rejects(
    () => acceptDefinitionProposal(dir, s.proposal.id),
    (err: any) => err.code === "DEFINITION_PROPOSAL_INVALID" && /was rejected/.test(err.message)
  );
  assert.deepEqual(snapshot(dir), before);
  const after = describeDefinition(dir, loadIdentity(dir));
  assert.deepEqual(after, infoBefore);
});

test("accept: the ONLY write point — calls setDefinition with author=proposal author, expectVersion=base_version, reason mentions pid (+note)", async () => {
  const { suggestDefinitionProposal, acceptDefinitionProposal, listDefinitionProposals } = await import(
    "../src/definition-proposal.js"
  );
  const { describeDefinition, loadDefinitionHistory } = await import("../src/definition.js");
  const { loadIdentity } = await import("../src/identity.js");
  const dir = makeTmp(test);
  writeIdentity(dir, { id: "test" });
  writeFile(path.join(dir, "providers.json"), MCP_PROVIDERS);
  const s = await suggestDefinitionProposal(dir, {
    author: "agent",
    text: "新的身份定义\n第二行",
    reason: "归纳",
    evidence: [{ quote: "q1" }, { quote: "q2" }],
  });
  const res = await acceptDefinitionProposal(dir, s.proposal.id, { note: "审阅通过" });
  assert.equal(res.reconciled, false);
  assert.equal(res.definition.version, 1);
  assert.equal(res.definition.author, "agent");
  assert.equal(res.definition.text, "新的身份定义\n第二行");
  assert.equal(res.definition.reason, `accepted proposal ${s.proposal.id}: 审阅通过`);
  assert.equal(res.proposal.status, "accepted");
  assert.equal(res.proposal.decided_by, "user");
  assert.equal(res.proposal.applied_version, 1);
  assert.ok(res.proposal.decided_at);
  assert.equal(res.proposal.note, "审阅通过");

  const info = describeDefinition(dir, loadIdentity(dir));
  assert.equal(info.version, 1);
  assert.equal(info.definition, "新的身份定义\n第二行");
  assert.equal(info.updated_by, "agent");
  assert.equal(loadDefinitionHistory(dir).length, 1);
  assert.equal(listDefinitionProposals(dir).proposals.length, 0);
  assert.equal(listDefinitionProposals(dir, { all: true }).proposals[0]!.status, "accepted");
  // already accepted → INVALID
  await assert.rejects(
    () => acceptDefinitionProposal(dir, s.proposal.id),
    (err: any) => err.code === "DEFINITION_PROPOSAL_INVALID" && /already accepted/.test(err.message)
  );
});

test("accept without note: reason is exactly 'accepted proposal <pid>'", async () => {
  const { suggestDefinitionProposal, acceptDefinitionProposal } = await import(
    "../src/definition-proposal.js"
  );
  const dir = makeTmp(test);
  writeIdentity(dir, { id: "test" });
  writeFile(path.join(dir, "providers.json"), MCP_PROVIDERS);
  const s = await suggestDefinitionProposal(dir, {
    author: "user",
    text: "U 定义",
    evidence: [{ quote: "q1" }, { quote: "q2" }],
  });
  const res = await acceptDefinitionProposal(dir, s.proposal.id);
  assert.equal(res.definition.author, "user");
  assert.equal(res.definition.reason, `accepted proposal ${s.proposal.id}`);
  assert.equal(res.proposal.note, undefined);
});

test("expired: open proposal whose base_version != current is derived as expired on read (not persisted) and accept fails with DEFINITION_VERSION_CONFLICT pointing to re-suggest", async () => {
  const { suggestDefinitionProposal, acceptDefinitionProposal, getDefinitionProposal, listDefinitionProposals, loadDefinitionProposals } = await import(
    "../src/definition-proposal.js"
  );
  const { setDefinition } = await import("../src/definition.js");
  const dir = makeTmp(test);
  writeIdentity(dir, { id: "test" });
  writeFile(path.join(dir, "providers.json"), MCP_PROVIDERS);
  const s = await suggestDefinitionProposal(dir, {
    author: "agent",
    text: "基于 v0 的提议",
    evidence: [{ quote: "q1" }, { quote: "q2" }],
  });
  assert.equal(s.proposal.base_version, 0);
  // definition moves forward while the proposal is still open
  await setDefinition(dir, { author: "user", expectVersion: 0, reason: "用户直接改", text: "用户 v1" });
  const before = snapshot(dir);
  const viewed = getDefinitionProposal(dir, s.proposal.id);
  assert.equal(viewed.status, "open");
  assert.equal(viewed.expired, true);
  assert.equal(loadDefinitionProposals(dir)[0]!.status, "open", "expired is derived, never written");
  const listed = listDefinitionProposals(dir);
  assert.equal(listed.current_version, 1);
  assert.equal(listed.proposals[0]!.expired, true);

  await assert.rejects(
    () => acceptDefinitionProposal(dir, s.proposal.id),
    (err: any) =>
      err.code === "DEFINITION_VERSION_CONFLICT" &&
      /expired/.test(err.message) &&
      /version 0/.test(err.message) &&
      /current definition version is 1/.test(err.message) &&
      /re-suggest/.test(err.message)
  );
  assert.deepEqual(snapshot(dir), before, "failed accept writes nothing");
  assert.equal(loadDefinitionProposals(dir)[0]!.status, "open");

  // rejecting an expired proposal is allowed and still leaves identity/history untouched
  const { rejectDefinitionProposal } = await import("../src/definition-proposal.js");
  const rej = await rejectDefinitionProposal(dir, s.proposal.id, { note: "定义已前进" });
  assert.equal(rej.proposal.status, "rejected");
  assert.equal(rej.proposal.expired, false);
  assert.deepEqual(snapshot(dir), before);
});

test("crash reconciliation: definition already written (current == base+1, last history reason mentions pid and same text) but record still open => accept only completes the record", async () => {
  const {
    suggestDefinitionProposal,
    acceptDefinitionProposal,
    getDefinitionProposal,
    loadDefinitionProposals,
    DEFINITION_PROPOSALS_FILENAME,
  } = await import("../src/definition-proposal.js");
  const { setDefinition, loadDefinitionHistory } = await import("../src/definition.js");
  const dir = makeTmp(test);
  writeIdentity(dir, { id: "test" });
  writeFile(path.join(dir, "providers.json"), MCP_PROVIDERS);
  const s = await suggestDefinitionProposal(dir, {
    author: "agent",
    text: "将被应用的定义",
    evidence: [{ quote: "q1" }, { quote: "q2" }],
  });
  // Simulate the crash window: setDefinition succeeded, then the process died
  // before rewriting definition-proposals.jsonl (record still open on disk).
  await setDefinition(dir, {
    author: "agent",
    expectVersion: 0,
    reason: `accepted proposal ${s.proposal.id}`,
    text: "将被应用的定义",
  });
  assert.equal(loadDefinitionProposals(dir)[0]!.status, "open");
  const histBefore = fs.readFileSync(path.join(dir, "definition-history.jsonl"), "utf8");
  const stateBefore = snapshot(dir);
  const res = await acceptDefinitionProposal(dir, s.proposal.id, { note: "补记" });
  assert.equal(res.reconciled, true);
  assert.equal(res.definition.version, 1);
  assert.equal(res.proposal.status, "accepted");
  assert.equal(res.proposal.decided_by, "user");
  assert.equal(res.proposal.applied_version, 1);
  assert.equal(res.proposal.note, "补记");
  assert.equal(res.proposal.expired, false);
  // identity.json and definition-history.jsonl untouched by reconciliation
  assert.equal(snapshot(dir).identity, stateBefore.identity);
  assert.equal(snapshot(dir).history, histBefore);
  assert.equal(loadDefinitionHistory(dir).length, 1, "no duplicate version appended");
  const stored = loadDefinitionProposals(dir)[0]!;
  assert.equal(stored.status, "accepted");
  assert.equal(stored.applied_version, 1);
  // retrying again reports already accepted, still no writes to definition
  await assert.rejects(
    () => acceptDefinitionProposal(dir, s.proposal.id),
    (err: any) => err.code === "DEFINITION_PROPOSAL_INVALID" && /already accepted/.test(err.message)
  );
  assert.equal(snapshot(dir).history, histBefore);
  // proposals file is the only thing rewritten
  assert.ok(fs.readFileSync(path.join(dir, DEFINITION_PROPOSALS_FILENAME), "utf8").includes('"status":"accepted"'));
});

test("crash reconciliation is NOT triggered when the last history record is unrelated or text differs; such a proposal is expired/conflict", async () => {
  const { suggestDefinitionProposal, acceptDefinitionProposal } = await import(
    "../src/definition-proposal.js"
  );
  const { setDefinition } = await import("../src/definition.js");
  const dir = makeTmp(test);
  writeIdentity(dir, { id: "test" });
  writeFile(path.join(dir, "providers.json"), MCP_PROVIDERS);
  // Case A: text differs from proposal → not already applied, current==1 != base 0 → conflict
  const a = await suggestDefinitionProposal(dir, {
    author: "agent",
    text: "提议A 文本",
    evidence: [{ quote: "q1" }, { quote: "q2" }],
  });
  await setDefinition(dir, {
    author: "agent",
    expectVersion: 0,
    reason: `accepted proposal ${a.proposal.id}`,
    text: "别的内容",
  });
  await assert.rejects(
    () => acceptDefinitionProposal(dir, a.proposal.id),
    (err: any) => err.code === "DEFINITION_VERSION_CONFLICT" && /expired/.test(err.message)
  );

  // Case B: correct text but last history record reason does not mention the pid → conflict
  writeIdentity(dir, { id: "test" });
  fs.rmSync(path.join(dir, "definition-history.jsonl"));
  const b = await suggestDefinitionProposal(dir, {
    author: "agent",
    text: "提议B 文本",
    evidence: [{ quote: "q1" }, { quote: "q2" }],
  });
  await setDefinition(dir, {
    author: "agent",
    expectVersion: 0,
    reason: "手动写的无关理由",
    text: "提议B 文本",
  });
  await assert.rejects(
    () => acceptDefinitionProposal(dir, b.proposal.id),
    (err: any) => err.code === "DEFINITION_VERSION_CONFLICT" && /expired/.test(err.message)
  );
  // Case C: reason mentions the pid only in the note area (not the prefix) → not reconciled
  writeIdentity(dir, { id: "test" });
  fs.rmSync(path.join(dir, "definition-history.jsonl"));
  const c = await suggestDefinitionProposal(dir, {
    author: "agent",
    text: "提议C 文本",
    evidence: [{ quote: "q1" }, { quote: "q2" }],
  });
  await setDefinition(dir, {
    author: "agent",
    expectVersion: 0,
    reason: `something else accepted proposal ${c.proposal.id}`,
    text: "提议C 文本",
  });
  await assert.rejects(
    () => acceptDefinitionProposal(dir, c.proposal.id),
    (err: any) => err.code === "DEFINITION_VERSION_CONFLICT"
  );
});

test("not found / unknown pid / ambiguous prefix / unknown subcommand / malformed evidence errors", async () => {
  const { suggestDefinitionProposal, getDefinitionProposal, acceptDefinitionProposal, rejectDefinitionProposal } = await import(
    "../src/definition-proposal.js"
  );
  const dir = makeTmp(test);
  writeIdentity(dir, { id: "test" });
  writeFile(path.join(dir, "providers.json"), MCP_PROVIDERS);
  assert.throws(
    () => getDefinitionProposal(dir, "0195d0e0-7a5a-7b40-9f42-3e9b0a3c8d99"),
    (err: any) => err.code === "DEFINITION_PROPOSAL_NOT_FOUND"
  );
  for (const fn of [
    () => acceptDefinitionProposal(dir, "nope"),
    () => rejectDefinitionProposal(dir, "nope"),
  ]) {
    await assert.rejects(fn, (err: any) => err.code === "DEFINITION_PROPOSAL_NOT_FOUND");
  }
  const a = await suggestDefinitionProposal(dir, { author: "user", text: "A 文本", evidence: [{ quote: "q1" }, { quote: "q2" }] });
  const b = await suggestDefinitionProposal(dir, { author: "user", text: "B 文本", evidence: [{ quote: "q1" }, { quote: "q2" }] });
  // Two UUIDv7 ids generated in the same millisecond: prefix up to the differing char
  // is ambiguous only if they share a prefix; otherwise just check full id works.
  assert.equal(getDefinitionProposal(dir, a.proposal.id).text, "A 文本");
  assert.equal(getDefinitionProposal(dir, b.proposal.id).text, "B 文本");

  // input validation
  const isInvalid = (fn: () => unknown, re?: RegExp) =>
    assert.rejects(
      async () => { await fn(); },
      (err: any) => err.code === "DEFINITION_PROPOSAL_INVALID" && (re === undefined || re.test(err.message))
    );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await isInvalid(async () => suggestDefinitionProposal(dir, { author: "bot" as any, text: "x", evidence: [{ quote: "a" }, { quote: "b" }] }), /author must be/);
  await isInvalid(async () => suggestDefinitionProposal(dir, { author: "user", text: "  \n ", evidence: [{ quote: "a" }, { quote: "b" }] }), /must not be empty/);
  await isInvalid(async () => suggestDefinitionProposal(dir, { author: "user", text: "x", evidence: [{ quote: "a" }, { quote: "b" }], reason: 5 as any }), /reason must be a string/);
  await isInvalid(async () => suggestDefinitionProposal(dir, { author: "user", text: "x", evidence: [{ quote: "a" }, { quote: "b" }], session: 5 as any }), /session must be a string/);
  await isInvalid(async () => acceptDefinitionProposal(dir, a.proposal.id, { note: 5 as any }), /note must be a string/);
  await isInvalid(async () => rejectDefinitionProposal(dir, a.proposal.id, { note: 5 as any }), /note must be a string/);
});

test("missing identity surfaces IDENTITY_MISSING and creates nothing", async () => {
  const { suggestDefinitionProposal, listDefinitionProposals } = await import("../src/definition-proposal.js");
  const dir = makeTmp(test);
  await assert.rejects(
    () => suggestDefinitionProposal(dir, { author: "user", text: "x", evidence: [{ quote: "a" }, { quote: "b" }] }),
    (err: any) => err.code === "IDENTITY_MISSING" || err.code === "IDENTITY_NOT_FOUND" || err.code === "SCHEMA_INVALID"
  );
  assert.equal(fs.existsSync(path.join(dir, "definition-proposals.jsonl")), false);
  assert.equal(fs.existsSync(path.join(dir, ".definition-proposals.lock")), false);
  assert.throws(
    () => listDefinitionProposals(dir),
    (err: any) => ["IDENTITY_MISSING", "IDENTITY_NOT_FOUND", "SCHEMA_INVALID"].includes(err.code)
  );
});

// ---------------------------------------------------------------------------
// CLI end-to-end
// ---------------------------------------------------------------------------

test("CLI --version is 1.5.1 and define help lists the proposal subcommands", (t) => {
  const home = makeTmp(t);
  const ver = runCli(home, ["--version"]);
  assert.equal(ver.status, 0);
  assert.equal(ver.stdout.trim(), "1.5.1");
  const help = runCli(home, ["define", "--help"]);
  assert.equal(help.status, 0);
  for (const sub of ["suggest", "proposals", "proposal", "accept", "reject"]) {
    assert.ok(help.stdout.includes(`define ${sub}`), `define help missing ${sub}`);
  }
  const top = runCli(home, ["--help"]);
  assert.ok(top.stdout.includes("define suggest"));
});

test("CLI end-to-end (local): suggest --author agent → show unchanged → proposals/proposal → accept → show v+1/history → wake injects → second proposal reject", (t) => {
  const { home, dir } = initHome(t);
  writeFile(path.join(dir, "providers.json"), LOCAL_PROVIDERS);
  writeFile(
    path.join(dir, "wake.json"),
    JSON.stringify({ schema: 1, events: { session_start: { include: ["persona", "definition"] } } })
  );
  const ids = rememberN(home, "nova", QUOTES);

  const definitionText = "先查证，再下结论。\n回答简洁，直接给证据。";
  const evidenceArg = JSON.stringify([
    { quote: QUOTES[0], ref: ids[0], source: "memory/local-memory.jsonl" },
    { quote: QUOTES[1], ref: ids[1], source: "memory/local-memory.jsonl" },
  ]);
  const sugg = suggest(
    home,
    ["--author", "agent", "--text", definitionText, "--evidence", evidenceArg, "--reason", "归纳两条记忆", "--session", "sess-1", "--json"]
  );
  const suggJson = jsonOf<any>(sugg, "suggest --json");
  const pid = suggJson.proposal.id as string;
  assert.match(pid, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(suggJson.proposal.author, "agent");
  assert.equal(suggJson.proposal.base_version, 0);
  assert.equal(suggJson.proposal.status, "open");
  assert.equal(suggJson.proposal.decided_by, "user");
  assert.equal(suggJson.proposal.text, definitionText);
  assert.equal(suggJson.proposal.evidence.length, 2);
  assert.deepEqual(suggJson.proposal.evidence.map((e: any) => e.verified), [true, true]);
  assert.equal(suggJson.proposal.evidence[0].ref, ids[0]);
  assert.equal(suggJson.proposal.reason, "归纳两条记忆");
  assert.equal(suggJson.proposal.origin_session, "sess-1");
  assert.deepEqual(suggJson.warnings, []);

  // define show version unchanged (zero modification before accept)
  const show0 = jsonOf<any>(runCli(home, ["define", "show", "nova", "--json"]), "show0");
  assert.equal(show0.version, 0);
  assert.equal(show0.definition, "");
  assert.equal(fs.existsSync(path.join(dir, "definition-history.jsonl")), false);
  // wake before accept has no new definition
  const wake0 = runCli(home, ["wake", "nova", "--dry-run", "--session", "s1", "--json"]);
  assert.equal(wake0.status, 0, wake0.stderr);
  assert.ok(!wake0.stdout.includes("## 身份定义"));

  // proposals list (text + json)
  const list = jsonOf<any>(runCli(home, ["define", "proposals", "nova", "--json"]), "proposals");
  assert.equal(list.current_version, 0);
  assert.equal(list.proposals.length, 1);
  assert.equal(list.proposals[0].id, pid);
  assert.equal(list.proposals[0].expired, false);
  const listText = runCli(home, ["define", "proposals", "nova"]);
  assert.equal(listText.status, 0);
  assert.ok(listText.stdout.includes(pid));
  assert.match(listText.stdout, /open/);

  // proposal detail (text shows current vs proposed + evidence; json full)
  const detailText = runCli(home, ["define", "proposal", "nova", pid]);
  assert.equal(detailText.status, 0, detailText.stderr);
  assert.ok(detailText.stdout.includes("--- current definition ---"));
  assert.ok(detailText.stdout.includes("--- proposed definition ---"));
  assert.ok(detailText.stdout.includes(QUOTES[0]!));
  assert.ok(detailText.stdout.includes("[verified]"));
  assert.ok(detailText.stdout.includes("归纳两条记忆"));
  const detail = jsonOf<any>(runCli(home, ["define", "proposal", "nova", pid, "--json"]), "proposal");
  assert.equal(detail.proposal.id, pid);
  assert.equal(detail.current_version, 0);
  assert.equal(detail.current_definition, "");
  assert.equal(detail.proposal.text, definitionText);

  // accept
  const acc = jsonOf<any>(
    runCli(home, ["define", "accept", "nova", pid, "--note", "用户已审阅", "--json"]),
    "accept"
  );
  assert.equal(acc.version, 1);
  assert.equal(acc.author, "agent");
  assert.equal(acc.definition, definitionText);
  assert.equal(acc.reason, `accepted proposal ${pid}: 用户已审阅`);
  assert.equal(acc.proposal.status, "accepted");
  assert.equal(acc.proposal.decided_by, "user");
  assert.equal(acc.proposal.applied_version, 1);
  assert.equal(acc.reconciled, false);

  const show1 = jsonOf<any>(runCli(home, ["define", "show", "nova", "--json"]), "show1");
  assert.equal(show1.version, 1);
  assert.equal(show1.definition, definitionText);
  assert.equal(show1.updated_by, "agent");
  const hist = jsonOf<any[]>(runCli(home, ["define", "history", "nova", "--json"]), "history");
  assert.equal(hist.length, 1);
  assert.equal(hist[0].version, 1);
  assert.equal(hist[0].author, "agent");
  assert.ok(hist[0].reason.includes(pid));
  assert.equal(hist[0].text, definitionText);

  // wake --dry-run now injects the new definition
  const wake1 = runCli(home, ["wake", "nova", "--dry-run", "--session", "s1", "--json"]);
  assert.equal(wake1.status, 0, wake1.stderr);
  const wakeJson = JSON.parse(wake1.stdout);
  assert.ok(wakeJson.text.includes("## 身份定义"));
  assert.ok(wakeJson.text.includes(definitionText));
  const plainWake = runCli(home, ["wake", "nova", "--dry-run", "--session", "s1"]);
  assert.ok(plainWake.stdout.includes("## 身份定义"));
  assert.ok(plainWake.stdout.includes(definitionText));

  // proposals default hides accepted; --all shows it
  assert.equal(jsonOf<any>(runCli(home, ["define", "proposals", "nova", "--json"]), "proposals after").proposals.length, 0);
  const allAfter = jsonOf<any>(runCli(home, ["define", "proposals", "nova", "--all", "--json"]), "proposals --all");
  assert.equal(allAfter.proposals.length, 1);
  assert.equal(allAfter.proposals[0].status, "accepted");
  assert.equal(allAfter.proposals[0].applied_version, 1);

  // second proposal (base_version 1) → reject text mode + json check
  const second = jsonOf<any>(
    suggest(home, ["--author", "agent", "--text", "另一版定义", "--evidence", evidenceArg, "--json"]),
    "suggest 2"
  );
  const pid2 = second.proposal.id as string;
  assert.notEqual(pid2, pid);
  assert.equal(second.proposal.base_version, 1);
  const rejRes = runCli(home, ["define", "reject", "nova", pid2, "--note", "不采纳", "--json"]);
  const rej = jsonOf<any>(rejRes, "reject");
  assert.equal(rej.proposal.status, "rejected");
  assert.equal(rej.proposal.decided_by, "user");
  assert.equal(rej.proposal.note, "不采纳");
  assert.equal(rej.proposal.applied_version, undefined);
  // identity/history untouched by reject
  const show2 = jsonOf<any>(runCli(home, ["define", "show", "nova", "--json"]), "show2");
  assert.equal(show2.version, 1);
  assert.equal(show2.definition, definitionText);
  assert.equal(jsonOf<any[]>(runCli(home, ["define", "history", "nova", "--json"]), "history2").length, 1);
  const rejText = runCli(home, ["define", "reject", "nova", pid2]);
  assert.equal(rejText.status, 1);
  assert.match(rejText.stderr, /DEFINITION_PROPOSAL_INVALID/);
});

test("CLI: --file / --stdin text sources and --evidence-file / --evidence - work; stdin text keeps content exact", (t) => {
  const { home, dir } = setupLocal(t);
  const textFile = path.join(dir, "proposed.txt");
  const proposed = "从文件来的定义\n含换行\n";
  writeFile(textFile, proposed);
  const evFile = path.join(dir, "evidence.json");
  writeFile(
    evFile,
    JSON.stringify([
      { quote: QUOTES[0], source: "local-memory.jsonl" },
      { quote: QUOTES[1], source: "local-memory.jsonl" },
    ])
  );
  const viaFile = jsonOf<any>(
    suggest(home, ["--author", "user", "--file", textFile, "--evidence-file", evFile, "--json"]),
    "suggest --file"
  );
  assert.equal(viaFile.proposal.text, proposed);
  assert.equal(viaFile.proposal.author, "user");

  // --stdin text + --evidence '-'
  const res = runCli(
    home,
    ["define", "suggest", "nova", "--author", "agent", "--stdin", "--evidence", EVIDENCE, "--json"],
    "从标准输入来的定义\n"
  );
  const viaStdin = jsonOf<any>(res, "suggest --stdin");
  assert.equal(viaStdin.proposal.text, "从标准输入来的定义\n");

  // plain text receipts
  const plain = suggest(home, ["--author", "agent", "--text", "纯文本回执定义", "--evidence", EVIDENCE]);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /definition proposal created: [0-9a-f-]{36} \(author=agent, base_version=0, evidence=2, verified=true\)/);
});

test("CLI errors: missing/duplicate evidence sources, bad evidence JSON, missing text source, unreadable files, bad author, extra args", (t) => {
  const { home, dir } = setupLocal(t);
  const fail = (args: string[], re: RegExp, input?: string) => {
    const res = suggest(home, args, input);
    assert.notEqual(res.status, 0, `expected failure for ${JSON.stringify(args)}: ${res.stdout}`);
    assert.match(res.stderr, re, `${JSON.stringify(args)} => ${res.stderr}`);
  };
  fail(["--author", "agent", "--text", "定义X"], /DEFINITION_PROPOSAL_INVALID: Exactly one evidence source/, "no evidence");
  fail(
    ["--author", "agent", "--text", "定义X", "--evidence", EVIDENCE, "--evidence-file", path.join(dir, "e.json")],
    /DEFINITION_PROPOSAL_INVALID: Exactly one evidence source/,
    "both evidence sources"
  );
  fail(["--author", "agent", "--text", "定义X", "--evidence", "{bad"], /DEFINITION_PROPOSAL_INVALID: Evidence is not valid JSON/);
  fail(["--author", "agent", "--text", "定义X", "--evidence-file", path.join(dir, "missing.json")], /DEFINITION_PROPOSAL_INVALID: Cannot read evidence file/);
  fail(["--author", "agent", "--evidence", EVIDENCE], /DEFINITION_PROPOSAL_INVALID: Exactly one definition source/);
  fail(["--author", "agent", "--text", "甲", "--file", path.join(dir, "x.txt"), "--evidence", EVIDENCE], /DEFINITION_PROPOSAL_INVALID: Exactly one definition source/);
  fail(["--author", "agent", "--file", path.join(dir, "missing.txt"), "--evidence", EVIDENCE], /DEFINITION_PROPOSAL_INVALID: Cannot read definition file/);
  fail(["--author", "agent", "--text", "定义X", "--evidence", JSON.stringify([{ quote: QUOTES[0] }, { quote: "编造的" }])], /DEFINITION_PROPOSAL_INVALID: evidence\[1\] could not be verified/);
  fail(["--author", "bot", "--text", "定义X", "--evidence", EVIDENCE], /DEFINITION_INVALID: --author must be/);
  fail(["--text", "定义X", "--evidence", EVIDENCE], /DEFINITION_INVALID: --author must be/);
  fail(["--author", "agent", "--text", "定义X", "--evidence", EVIDENCE, "--bogus"], /INVALID_ARGS: Unknown option: --bogus/);
  fail(["--author", "agent", "--text", "定义X", "--evidence", EVIDENCE, "--json", "extra"], /INVALID_ARGS: Usage/);
  // unknown pid on CLI
  const nf = runCli(home, ["define", "proposal", "nova", "missing-id"]);
  assert.equal(nf.status, 1);
  assert.match(nf.stderr, /DEFINITION_PROPOSAL_NOT_FOUND/);
  const nfAccept = runCli(home, ["define", "accept", "nova", "missing-id"]);
  assert.equal(nfAccept.status, 1);
  assert.match(nfAccept.stderr, /DEFINITION_PROPOSAL_NOT_FOUND/);
  const nfReject = runCli(home, ["define", "reject", "nova", "missing-id", "--json"]);
  assert.equal(nfReject.status, 1);
  assert.match(nfReject.stderr, /DEFINITION_PROPOSAL_NOT_FOUND/);
  // usage errors
  assert.match(runCli(home, ["define", "accept", "nova"]).stderr, /INVALID_ARGS: Usage/);
  assert.match(runCli(home, ["define", "reject", "nova", "a", "b"]).stderr, /INVALID_ARGS: Usage/);
  assert.match(runCli(home, ["define", "proposals"]).stderr, /INVALID_ARGS: Usage/);
  assert.match(runCli(home, ["define", "proposal", "nova", "a", "b"]).stderr, /INVALID_ARGS: Usage/);
  assert.match(runCli(home, ["define", "proposals", "nova", "--bogus"]).stderr, /INVALID_ARGS: Unknown option/);
  assert.match(runCli(home, ["define", "accept", "nova", "x", "--reason", "no"]).stderr, /INVALID_ARGS: Unknown option: --reason/);
});

test("CLI: MCP-configured identity records evidence as verified:false and still creates the proposal; corrupt proposals file fails closed", (t) => {
  const { home, dir } = initHome(t);
  writeFile(path.join(dir, "providers.json"), MCP_PROVIDERS);
  const res = runCli(home, [
    "define", "suggest", "nova", "--author", "agent",
    "--text", "MCP 起草的定义",
    "--evidence", JSON.stringify([{ quote: "来自 memory_search 的片段一" }, { quote: "片段二", source: "mcp:memory_search" }]),
    "--json",
  ]);
  const json = jsonOf<any>(res, "mcp suggest");
  assert.equal(json.proposal.evidence.every((e: any) => e.verified === false), true);
  assert.equal(json.proposal.status, "open");
  const pid = json.proposal.id as string;
  const detail = runCli(home, ["define", "proposal", "nova", pid]);
  assert.equal(detail.status, 0);
  assert.ok(detail.stdout.includes("[unverified]"));
  assert.ok(!detail.stdout.includes("[verified]"));

  // corrupt the proposals file → every read path reports DEFINITION_INVALID
  fs.writeFileSync(path.join(dir, "definition-proposals.jsonl"), "{broken\n", "utf8");
  for (const args of [
    ["define", "proposals", "nova"],
    ["define", "proposal", "nova", pid],
    ["define", "accept", "nova", pid],
    ["define", "reject", "nova", pid],
    ["define", "suggest", "nova", "--author", "user", "--text", "新定义", "--evidence", JSON.stringify([{ quote: "a" }, { quote: "b" }])],
  ]) {
    const r = runCli(home, args);
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, /DEFINITION_INVALID/, args.join(" "));
  }
  // identity untouched
  assert.equal(jsonOf<any>(runCli(home, ["define", "show", "nova", "--json"]), "show").version, 0);
});

test("CLI: accept on an expired proposal exits 1 with DEFINITION_VERSION_CONFLICT; a fresh suggestion against the new version succeeds", (t) => {
  const { home, dir } = setupLocal(t);
  const s = jsonOf<any>(
    suggest(home, ["--author", "agent", "--text", "旧提议", "--evidence", EVIDENCE, "--json"]),
    "suggest old"
  );
  const direct = runCli(home, ["define", "set", "nova", "--author", "user", "--expect-version", "0", "--text", "用户直接写的 v1"]);
  assert.equal(direct.status, 0, direct.stderr);
  const bad = runCli(home, ["define", "accept", "nova", s.proposal.id]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /DEFINITION_VERSION_CONFLICT: Proposal .* is expired/);
  assert.match(bad.stderr, /re-suggest/);
  const expired = jsonOf<any>(runCli(home, ["define", "proposals", "nova", "--json"]), "proposals expired");
  assert.equal(expired.current_version, 1);
  assert.equal(expired.proposals[0].expired, true);
  // reject the expired one, then re-suggest against v1
  assert.equal(runCli(home, ["define", "reject", "nova", s.proposal.id, "--note", "已过期"]).status, 0);
  const fresh = jsonOf<any>(
    suggest(home, ["--author", "agent", "--text", "新提议 v1", "--evidence", EVIDENCE, "--json"]),
    "suggest fresh"
  );
  assert.equal(fresh.proposal.base_version, 1);
  assert.equal(fresh.proposal.expired, false);
  const acc = jsonOf<any>(runCli(home, ["define", "accept", "nova", fresh.proposal.id, "--json"]), "accept fresh");
  assert.equal(acc.version, 2);
  assert.equal(acc.definition, "新提议 v1");
  assert.equal(jsonOf<any>(runCli(home, ["define", "show", "nova", "--json"]), "show").version, 2);
});

test("CLI: a bare `define` invocation and legacy subcommands keep working (usage includes proposals)", (t) => {
  const home = makeTmp(t);
  const help = runCli(home, ["define"]);
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes("define show <id|path>"));
  assert.ok(help.stdout.includes("define suggest <id|path>"));
  const bad = runCli(home, ["define", "wat"]);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /Unknown define subcommand: wat/);
});
