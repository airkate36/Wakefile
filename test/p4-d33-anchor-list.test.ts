import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { IdentityRpcService, type ClientAnchor, type ClientAnchorDetail, type ClientState, type RpcResult } from "../src/dsh/identity-rpc.js";
import { HostSessionsAdapter, extractGistFromEvents, type HostSessionServices } from "../src/dsh/host-sessions.js";
import { bindValidatedChoice, listRecentAnchors } from "../src/choice.js";
import { makeTempDir, rmrf, writeDirFile, writeIdentity } from "./helpers.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function writeId(identitiesDir: string, slug: string, name: string): void {
  const dir = path.join(identitiesDir, slug);
  writeIdentity(dir, { id: slug, uid: randomUUID(), name });
  writeDirFile(dir, "persona/00-base.md", `# ${slug}\n\n你是${name}。\n`);
  writeDirFile(dir, "handoff.md", "");
}

interface FakeHost {
  archived: Set<string>;
  titles: Map<string, string>;
  /** sessionId -> event list fed to extractGistFromEvents via readSession. */
  sessions: Map<string, unknown[]>;
  calls: string[];
  failArchive: boolean;
  failFollow: boolean;
  failTitles: boolean;
  failSessions: boolean;
  services: HostSessionServices;
}

function fakeHost(): FakeHost {
  const host: FakeHost = {
    archived: new Set(),
    titles: new Map(),
    sessions: new Map(),
    calls: [],
    failArchive: false,
    failFollow: false,
    failTitles: false,
    failSessions: false,
    services: {},
  };
  host.services = {
    sessionQuery: {
      readTitleSnapshots: async (ids: string[]) => {
        host.calls.push("readTitleSnapshots");
        if (host.failTitles) throw new Error("title store down at C:\\secret\\path");
        return ids.map((id) =>
          host.titles.has(id)
            ? { sessionId: id, status: "fulfilled", value: { title: { title: host.titles.get(id), updatedAt: Date.parse("2026-12-10T08:00:00Z") } } }
            : { sessionId: id, status: "rejected", reason: "none" }
        );
      },
      readSession: async (id: string) => {
        host.calls.push(`readSession:${id}`);
        if (host.failSessions) throw new Error("session store down");
        return { events: host.sessions.get(id) ?? [] };
      },
      listSessions: async () => [],
    },
    workspaceController: {
      archiveSession: async ({ sessionId }: { sessionId: string }) => {
        host.calls.push(`archive:${sessionId}`);
        if (host.failArchive) throw new Error("boom");
        host.archived.add(sessionId);
        return { archivedSessionIds: [...host.archived] };
      },
      unarchiveSession: async ({ sessionId }: { sessionId: string }) => {
        host.calls.push(`unarchive:${sessionId}`);
        if (host.failArchive) throw new Error("boom");
        host.archived.delete(sessionId);
        return { archivedSessionIds: [...host.archived] };
      },
      follow: (_signal?: AbortSignal) => {
        host.calls.push("follow");
        if (host.failFollow) throw new Error("follow unavailable");
        return (async function* () {
          yield { type: "baseline", value: { items: [], archivedSessionIds: [...host.archived], pinnedSessionIds: [] } };
          await new Promise(() => {}); // never ends: the adapter must stop after the first frame
        })();
      },
    },
  };
  return host;
}

interface Fx {
  root: string;
  identitiesDir: string;
  stateDir: string;
  service: IdentityRpcService;
  host: FakeHost;
  hostSessions?: HostSessionsAdapter;
}

function fixture(opts: { services?: () => HostSessionServices; noAdapter?: boolean } = {}): Fx {
  const root = makeTempDir("ai-d33-");
  const identitiesDir = path.join(root, "identities");
  const stateDir = path.join(root, "state");
  writeId(identitiesDir, "alpha", "远");
  writeId(identitiesDir, "beta", "青岚");
  const host = fakeHost();
  const agents = new Map<string, unknown>([["s1", { id: "s1" }]]);
  const hostSessions = opts.noAdapter
    ? undefined
    : new HostSessionsAdapter({ getServices: opts.services ?? (() => host.services), timeoutMs: 400 });
  const service = new IdentityRpcService({
    config: { identitiesDir, stateDir, identityByWorkspace: { [root]: "alpha" } },
    getAgent: (id) => agents.get(id),
    resolveWorkspace: {
      mapped: () => true,
      match: () => "alpha",
      fallbackSlug: () => null,
      ensure: async () => root,
    },
    warn: () => {},
    ...(hostSessions ? { hostSessions } : {}),
  });
  return { root, identitiesDir, stateDir, service, host, ...(hostSessions ? { hostSessions } : {}) };
}

function bind(fx: Fx, sessionId: string, slug: "alpha" | "beta", anchorId: string | null = null): void {
  const dir = path.join(fx.identitiesDir, slug);
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, "identity.json"), "utf8"));
  bindValidatedChoice(fx.stateDir, sessionId, {
    mode: "identity" as const,
    source: "explicit" as const,
    identityId: slug,
    identityUid: cfg.uid as string,
    identityDir: dir,
    cfg,
    personaDigest: "d",
    personaPack: "default",
    anchorId,
  } as never);
}

const SIGNAL = new AbortController().signal;
async function call<T = ClientState>(fx: Fx, endpoint: string, payload: unknown): Promise<RpcResult<T>> {
  return (await fx.service.call(endpoint, payload, SIGNAL)) as RpcResult<T>;
}
function ok<T>(res: RpcResult<T>): T {
  assert.equal(res.ok, true, res.ok ? "" : `unexpected failure ${res.error.code}: ${res.error.message}`);
  return (res as { ok: true; value: T }).value;
}
function anchor(st: ClientState, id: string): ClientAnchor {
  const a = st.anchors.find((x) => x.anchorId === id);
  assert.ok(a, `anchor ${id} missing`);
  return a!;
}
function lockFiles(fx: Fx): Record<string, string> {
  const dir = path.join(fx.stateDir, "sessions");
  const out: Record<string, string> = {};
  for (const n of fs.existsSync(dir) ? fs.readdirSync(dir) : []) out[n] = fs.readFileSync(path.join(dir, n), "utf8");
  return out;
}

// ---------------------------------------------------------------------------
// Client loader (pure list model)
// ---------------------------------------------------------------------------

const CLIENT_PATH = fileURLToPath(new URL("../../client/client.js", import.meta.url));
interface ModelHooks {
  buildAnchorModel(
    anchors: unknown[],
    opts: { query?: string; includeArchived?: boolean }
  ): { groups: Array<{ key: string; title: string; rows: Array<{ anchorId: string }> }>; count: number; hidden: number; searching: boolean };
  anchorSuccessorText(a: unknown): string;
}
function loadModel(): ModelHooks {
  const React = {
    createElement: () => ({}),
    useState: (i: unknown) => [i, () => {}],
    useRef: (i: unknown) => ({ current: i }),
    useCallback: (f: unknown) => f,
    useEffect: () => {},
  };
  let captured: { factory?: (req: (id: string) => unknown) => unknown } | null = null;
  vm.runInNewContext(fs.readFileSync(CLIENT_PATH, "utf8"), {
    console,
    window: { __ModuleLoader__: { load: (spec: never) => { captured = spec; } } },
  });
  const mod = captured!.factory!((id) => {
    if (id === "react") return React;
    throw new Error(id);
  }) as { __test: ModelHooks };
  return mod.__test;
}
const M = loadModel();
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v));

function row(over: Partial<ClientAnchor> & { anchorId: string }): ClientAnchor {
  return {
    identityId: "alpha",
    identityName: "远",
    identityKnown: true,
    time: "2026-12-01T00:00:00.000Z",
    shortId: over.anchorId.slice(0, 8),
    label: over.anchorId,
    title: null,
    status: "ok",
    reason: null,
    archived: false,
    lastActive: "2026-12-01T00:00:00.000Z",
    successors: [],
    gist: null,
    ...over,
  } as ClientAnchor;
}

// ---------------------------------------------------------------------------
// Client model: filter / search / group / sort
// ---------------------------------------------------------------------------

test("d33 model: default hides archived and unavailable rows; the checkbox shows them; unknown archive state is not hidden", () => {
  const rows = [
    row({ anchorId: "a-live" }),
    row({ anchorId: "a-archived", archived: true }),
    row({ anchorId: "a-stale", status: "stale", identityKnown: false, identityName: null }),
    row({ anchorId: "a-unknown", archived: null }),
  ];
  const def = plain(M.buildAnchorModel(rows, {}));
  const ids = def.groups.flatMap((g) => g.rows.map((r) => r.anchorId)).sort();
  assert.deepEqual(ids, ["a-live", "a-unknown"]);
  assert.equal(def.hidden, 2);
  const all = plain(M.buildAnchorModel(rows, { includeArchived: true }));
  assert.equal(all.count, 4);
  assert.equal(all.hidden, 0);
});

test("d33 model: search matches title substring (case-insensitive), id prefix >=4 chars, full id; no match gives empty; query is not a regex", () => {
  const rows = [
    row({ anchorId: "session-0e81b27c-aaaa", title: "Alpha 设计讨论" }),
    row({ anchorId: "session-9f00ffee-bbbb", title: "周报 (v2)" }),
    row({ anchorId: "xyz", title: null }),
  ];
  const ids = (q: string) => plain(M.buildAnchorModel(rows, { query: q })).groups.flatMap((g) => g.rows.map((r) => r.anchorId));
  assert.deepEqual(ids("alpha"), ["session-0e81b27c-aaaa"]);
  assert.deepEqual(ids("设计"), ["session-0e81b27c-aaaa"]);
  assert.deepEqual(ids("session-0e81"), ["session-0e81b27c-aaaa"]);
  assert.deepEqual(ids("sess"), ["session-0e81b27c-aaaa", "session-9f00ffee-bbbb"].sort());
  assert.deepEqual(ids("ses"), [], "3-char id prefixes are too short to match ids");
  assert.deepEqual(ids("xyz"), ["xyz"], "a full id matches regardless of length");
  assert.deepEqual(ids("(v2)"), ["session-9f00ffee-bbbb"], "regex metacharacters are literal");
  assert.deepEqual(ids(".*"), []);
  const none = plain(M.buildAnchorModel(rows, { query: "没有这个" }));
  assert.equal(none.count, 0);
  assert.equal(none.searching, true);
});

test("d33 model: search also matches the gist line (浓缩主干)", () => {
  const rows = [
    row({ anchorId: "session-0e81b27c-aaaa", title: null, gist: "用户问：帮我看看 agent-identity 的验收判据；最后：逐项给出结果" }),
    row({ anchorId: "session-9f00ffee-bbbb", title: null, gist: null }),
  ];
  const ids = (q: string) => plain(M.buildAnchorModel(rows, { query: q })).groups.flatMap((g) => g.rows.map((r) => r.anchorId));
  assert.deepEqual(ids("验收判据"), ["session-0e81b27c-aaaa"]);
  assert.deepEqual(ids("逐项"), ["session-0e81b27c-aaaa"]);
  assert.deepEqual(ids("agent-identity"), ["session-0e81b27c-aaaa"]);
  assert.deepEqual(ids("没有"), []);
});

test("d33 model: a non-empty search crosses archived / unavailable rows", () => {
  const rows = [row({ anchorId: "old-archived", title: "旧事", archived: true })];
  assert.equal(M.buildAnchorModel(rows, {}).count, 0);
  assert.equal(M.buildAnchorModel(rows, { query: "旧事" }).count, 1);
});

test("d33 model: groups by identity (title = name + count), rows by lastActive desc, unavailable identity last-seen group", () => {
  const rows = [
    row({ anchorId: "alpha-1", lastActive: "2026-12-02T00:00:00.000Z" }),
    row({ anchorId: "beta-1", identityId: "beta", identityName: "青岚", lastActive: "2026-12-05T00:00:00.000Z" }),
    row({ anchorId: "alpha-2", lastActive: "2026-12-04T00:00:00.000Z" }),
    row({ anchorId: "gone-1", identityId: "ghost", identityName: null, identityKnown: false, status: "stale", lastActive: "2026-12-03T00:00:00.000Z" }),
  ];
  const m = plain(M.buildAnchorModel(rows, { includeArchived: true }));
  assert.deepEqual(m.groups.map((g) => g.title), ["青岚 · 1", "远 · 2", "身份不可用 · 1"]);
  assert.deepEqual(m.groups[1]!.rows.map((r) => r.anchorId), ["alpha-2", "alpha-1"]);
});

test("d33 model: successor text lists every successor", () => {
  const a = row({
    anchorId: "A",
    successors: [
      { sessionId: "B", shortId: "B", title: "续作 B", archived: false },
      { sessionId: "C", shortId: "session-…", title: null, archived: false },
    ],
  });
  assert.equal(M.anchorSuccessorText(a), "由 续作 B、session-… 接续");
  assert.equal(M.anchorSuccessorText(row({ anchorId: "Z" })), "");
});

// ---------------------------------------------------------------------------
// RPC: state enrichment
// ---------------------------------------------------------------------------

test("d33 rpc: state carries titles, archived flags, lastActive; archived A hides behind live successor B", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  bind(fx, "session-A-aaaaaaaa", "alpha");
  bind(fx, "session-B-bbbbbbbb", "alpha", "session-A-aaaaaaaa");
  fx.host.titles.set("session-A-aaaaaaaa", "A 对话");
  fx.host.titles.set("session-B-bbbbbbbb", "B 续作");
  fx.host.archived.add("session-A-aaaaaaaa");
  const st = ok(await call(fx, "state", { sessionId: "s1" }));
  const a = anchor(st, "session-A-aaaaaaaa");
  assert.equal(a.title, "A 对话");
  assert.equal(a.archived, true);
  assert.equal(a.lastActive, "2026-12-10T08:00:00.000Z");
  assert.deepEqual(a.successors.map((s) => [s.sessionId, s.title, s.archived]), [["session-B-bbbbbbbb", "B 续作", false]]);
  assert.equal(anchor(st, "session-B-bbbbbbbb").archived, false);
  assert.equal(st.anchorHost.archiveKnown, true);
  assert.equal(st.anchorHost.archiveSupported, true);
});

test("d33 rpc: A -> B and A -> C: both successors listed; archived successors are dropped", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  bind(fx, "session-A-aaaaaaaa", "alpha");
  bind(fx, "session-B-bbbbbbbb", "alpha", "session-A-aaaaaaaa");
  bind(fx, "session-C-cccccccc", "alpha", "session-A-aaaaaaaa");
  let st = ok(await call(fx, "state", { sessionId: "s1" }));
  assert.deepEqual(anchor(st, "session-A-aaaaaaaa").successors.map((s) => s.sessionId), ["session-B-bbbbbbbb", "session-C-cccccccc"]);
  fx.host.archived.add("session-C-cccccccc");
  // The Host archive set changed outside this adapter (hotfix2 caches snapshots).
  fx.hostSessions!.invalidate();
  st = ok(await call(fx, "state", { sessionId: "s1" }));
  assert.deepEqual(anchor(st, "session-A-aaaaaaaa").successors.map((s) => s.sessionId), ["session-B-bbbbbbbb"]);
});

test("d33 rpc: subagent sessions with a lock are hidden from the continue list", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  bind(fx, "session-A-aaaaaaaa", "alpha");
  bind(fx, "43d0f7d0-1111-4222-8333-9444a5556666", "alpha");
  fx.host.services.sessionQuery!.listSessions = async () => [
    { header: { id: "session-A-aaaaaaaa", createdAt: 1, origin: undefined } },
    { header: { id: "43d0f7d0-1111-4222-8333-9444a5556666", createdAt: 2, origin: "subagent" } },
  ];
  const st = ok(await call(fx, "state", { sessionId: "s1" }));
  assert.deepEqual(st.anchors.map((a) => a.anchorId), ["session-A-aaaaaaaa"]);
});

test("d33 rpc: deleted identity row stays visible with reason, status stale and no successor guess", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  bind(fx, "session-X-xxxxxxxx", "beta");
  fs.rmSync(path.join(fx.identitiesDir, "beta"), { recursive: true, force: true });
  const st = ok(await call(fx, "state", { sessionId: "s1" }));
  const a = anchor(st, "session-X-xxxxxxxx");
  assert.equal(a.status, "stale");
  assert.equal(a.identityKnown, false);
  assert.equal(a.reason?.code, "ANCHOR_IDENTITY_MISSING");
  const model = plain(M.buildAnchorModel(st.anchors, { includeArchived: true }));
  assert.equal(model.groups[0]!.title, "身份不可用 · 1");
  assert.equal(M.buildAnchorModel(st.anchors, {}).count, 0, "hidden by default");
});

test("d33 spike degradation: no Host adapter / missing services / failing reads -> archived null (never false), title null, no throw", async (t) => {
  const none = fixture({ noAdapter: true });
  t.after(() => rmrf(none.root));
  bind(none, "session-A-aaaaaaaa", "alpha");
  let st = ok(await call(none, "state", { sessionId: "s1" }));
  assert.equal(anchor(st, "session-A-aaaaaaaa").archived, null);
  assert.equal(st.anchorHost.archiveSupported, false);
  assert.equal(st.anchorHost.archiveKnown, false);

  const missing = fixture({ services: () => ({}) });
  t.after(() => rmrf(missing.root));
  bind(missing, "session-A-aaaaaaaa", "alpha");
  st = ok(await call(missing, "state", { sessionId: "s1" }));
  assert.equal(anchor(st, "session-A-aaaaaaaa").archived, null);
  assert.equal(anchor(st, "session-A-aaaaaaaa").lastActive, anchor(st, "session-A-aaaaaaaa").time);
  assert.equal(M.buildAnchorModel(st.anchors, {}).count, 1, "unknown archive state is not hidden");

  const broken = fixture();
  t.after(() => rmrf(broken.root));
  bind(broken, "session-A-aaaaaaaa", "alpha");
  broken.host.failTitles = true;
  broken.host.failFollow = true;
  st = ok(await call(broken, "state", { sessionId: "s1" }));
  const a = anchor(st, "session-A-aaaaaaaa");
  assert.equal(a.title, null);
  assert.equal(a.archived, null);
  assert.ok(st.anchorHost.warnings.length >= 1);
  assert.ok(!JSON.stringify(st.anchorHost.warnings).includes("secret"), "warnings carry no raw error text / paths");
});

test("d33 spike degradation: a hanging Host read times out instead of blocking state", async (t) => {
  const fx = fixture({
    services: () => ({
      sessionQuery: { readTitleSnapshots: () => new Promise(() => {}) },
      workspaceController: { follow: () => (async function* () { await new Promise(() => {}); })() },
    }),
  });
  t.after(() => rmrf(fx.root));
  bind(fx, "session-A-aaaaaaaa", "alpha");
  const started = Date.now();
  const st = ok(await call(fx, "state", { sessionId: "s1" }));
  assert.ok(Date.now() - started < 3000);
  assert.equal(anchor(st, "session-A-aaaaaaaa").archived, null);
});

// ---------------------------------------------------------------------------
// RPC: anchorDetail + gist (v0.4.3)
// ---------------------------------------------------------------------------

const userEv = (text: string, kind = "user") => ({
  type: "user/message",
  data: { role: "user", content: [{ type: "text", text }], source: { kind } },
});
const asstEv = (text: string) => ({
  type: "assistant/message",
  data: { role: "assistant", message: { content: [{ type: "text", text }] } },
});
const injectedEv = (text: string) => userEv(text, "agent-identity");

test("d33 rpc: state carries a deterministic gist from the first real user input and last assistant text; injected inputs are skipped", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  bind(fx, "session-A-aaaaaaaa", "alpha");
  fx.host.sessions.set("session-A-aaaaaaaa", [
    injectedEv("你是远，维护线总监。"),
    userEv("帮我看看 agent-identity 的验收判据"),
    asstEv("我先读任务书，再给你逐项结果。"),
    userEv("好，开始吧"),
  ]);
  const st = ok(await call(fx, "state", { sessionId: "s1" }));
  const a = anchor(st, "session-A-aaaaaaaa");
  assert.equal(a.gist, "用户问：帮我看看 agent-identity 的验收判据；最后：我先读任务书，再给你逐项结果。");
});

test("d33 rpc: anchorDetail returns gist + up to 4 truncated trunks without guessing when Host is absent", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  bind(fx, "session-A-aaaaaaaa", "alpha");
  fx.host.sessions.set("session-A-aaaaaaaa", [
    injectedEv("系统注入：你是远。"),
    userEv("第一个问题，帮我重构 runner"),
    userEv("再补充一点"),
    asstEv("收到，先写最小块落盘。"),
  ]);
  const d = ok(await call<ClientAnchorDetail>(fx, "anchorDetail", { sessionId: "s1", anchorId: "session-A-aaaaaaaa" }));
  assert.equal(d.anchorId, "session-A-aaaaaaaa");
  assert.equal(d.identityName, "远");
  assert.equal(d.status, "ok");
  assert.equal(d.gist, "用户问：第一个问题，帮我重构 runner；最后：收到，先写最小块落盘。");
  assert.deepEqual(d.trunks.map((x) => x.role), ["user", "user", "assistant"]);
  assert.ok(d.trunks.every((x) => x.text.length > 0));
  assert.equal(d.trunks[0]!.text, "第一个问题，帮我重构 runner");
});

test("d33 rpc: anchorDetail validation mirrors archiveAnchor (unknown session / bad anchor / not in lock set / extra keys)", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  bind(fx, "session-A-aaaaaaaa", "alpha");
  const bad = async (payload: unknown, code: string) => {
    const r = await call(fx, "anchorDetail", payload);
    assert.equal(r.ok, false);
    assert.equal((r as { ok: false; error: { code: string } }).error.code, code);
  };
  await bad({ sessionId: "s1" }, "INVALID_ARGS");
  await bad({ sessionId: "s1", anchorId: "" }, "INVALID_ARGS");
  await bad({ sessionId: "s1", anchorId: 7 }, "INVALID_ARGS");
  await bad({ sessionId: "s1", anchorId: "session-A-aaaaaaaa", extra: 1 }, "INVALID_ARGS");
  await bad({ sessionId: "s1", anchorId: "session-not-bound" }, "ANCHOR_UNAVAILABLE");
  await bad({ sessionId: "session-unknown", anchorId: "session-A-aaaaaaaa" }, "INVALID_ARGS");
  await bad({ sessionId: "s1", anchorId: "s1" }, "INVALID_ARGS");
});

test("d33 model: gist trunks keep the last assistant text when there are four or more user inputs", () => {
  const g = extractGistFromEvents([
    userEv("第一个问题"),
    asstEv("第一段回答"),
    userEv("补充二"),
    userEv("补充三"),
    userEv("补充四"),
    asstEv("最后回答"),
  ]);
  assert.deepEqual(g.trunks.map((t) => t.role), ["user", "user", "user", "assistant"]);
  assert.deepEqual(g.trunks.map((t) => t.text), ["第一个问题", "补充三", "补充四", "最后回答"]);
  assert.equal(g.gist, "用户问：第一个问题；最后：最后回答");
});

test("d33 model: gist clip counts code points so emoji never split surrogates", () => {
  const g = extractGistFromEvents([userEv("😀".repeat(250)), asstEv("好")]);
  assert.equal(Array.from(g.trunks[0]!.text).length, 220);
  assert.equal(g.trunks[0]!.text.endsWith("…"), true);
});

test("d33 rpc: gist is null (not empty string) when the session cannot be read or has no usable content", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  bind(fx, "session-A-aaaaaaaa", "alpha");
  // no sessions entry -> readSession returns [] -> no gist
  let st = ok(await call(fx, "state", { sessionId: "s1" }));
  assert.equal(anchor(st, "session-A-aaaaaaaa").gist, null);

  fx.host.failSessions = true;
  fx.host.titles.set("session-A-aaaaaaaa", "A 对话");
  // Host availability changed outside the adapter (hotfix2 caches snapshots).
  fx.hostSessions!.invalidate();
  st = ok(await call(fx, "state", { sessionId: "s1" }));
  const a = anchor(st, "session-A-aaaaaaaa");
  assert.equal(a.gist, null);
  assert.equal(a.title, "A 对话", "titles/archived enrichment is independent of the gist read");
  assert.equal(st.anchorHost.archiveKnown, true);
  assert.ok(!st.anchorHost.warnings.some((w) => w.includes("gist")), "gist read failures are silent, not warnings");
});

// ---------------------------------------------------------------------------
// RPC: archive / unarchive
// ---------------------------------------------------------------------------

test("d33 rpc: archiveAnchor / unarchiveAnchor go through the Host, return fresh state and never touch locks", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  bind(fx, "session-A-aaaaaaaa", "alpha");
  bind(fx, "session-B-bbbbbbbb", "alpha");
  const before = lockFiles(fx);
  const st = ok(await call(fx, "archiveAnchor", { sessionId: "s1", anchorId: "session-A-aaaaaaaa" }));
  assert.equal(anchor(st, "session-A-aaaaaaaa").archived, true);
  assert.equal(anchor(st, "session-B-bbbbbbbb").archived, false);
  assert.deepEqual([...fx.host.archived], ["session-A-aaaaaaaa"]);
  assert.deepEqual(fx.host.calls.filter((c) => c.startsWith("archive")), ["archive:session-A-aaaaaaaa"]);
  const st2 = ok(await call(fx, "unarchiveAnchor", { sessionId: "s1", anchorId: "session-A-aaaaaaaa" }));
  assert.equal(anchor(st2, "session-A-aaaaaaaa").archived, false);
  assert.equal(fx.host.archived.size, 0);
  assert.deepEqual(lockFiles(fx), before, "session locks are untouched");
  assert.equal(listRecentAnchors({ stateDir: fx.stateDir, identitiesDir: fx.identitiesDir }).length, 2);
});

test("d33 rpc: archive parameter validation (unknown session, bad anchor, not in lock set, self, extra keys)", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  bind(fx, "session-A-aaaaaaaa", "alpha");
  const bad = async (payload: unknown, code: string) => {
    const r = await call(fx, "archiveAnchor", payload);
    assert.equal(r.ok, false);
    assert.equal((r as { ok: false; error: { code: string } }).error.code, code);
  };
  await bad({ sessionId: "nope", anchorId: "session-A-aaaaaaaa" }, "INVALID_ARGS");
  await bad({ sessionId: "s1" }, "INVALID_ARGS");
  await bad({ sessionId: "s1", anchorId: "" }, "INVALID_ARGS");
  await bad({ sessionId: "s1", anchorId: 7 }, "INVALID_ARGS");
  await bad({ sessionId: "s1", anchorId: "session-A-aaaaaaaa", extra: 1 }, "INVALID_ARGS");
  await bad({ sessionId: "s1", anchorId: "s1" }, "INVALID_ARGS");
  await bad({ sessionId: "s1", anchorId: "session-not-bound" }, "ANCHOR_UNAVAILABLE");
  assert.deepEqual(fx.host.calls.filter((c) => c.startsWith("archive")), [], "no Host write on rejected requests");
});

test("d33 rpc: Host write failure or missing service -> typed error, no state change, locks untouched", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  bind(fx, "session-A-aaaaaaaa", "alpha");
  const before = lockFiles(fx);
  fx.host.failArchive = true;
  const failed = await call(fx, "archiveAnchor", { sessionId: "s1", anchorId: "session-A-aaaaaaaa" });
  assert.equal(failed.ok, false);
  assert.equal((failed as { ok: false; error: { code: string; message: string } }).error.code, "ARCHIVE_FAILED");
  assert.ok(!(failed as { ok: false; error: { message: string } }).error.message.includes("boom"));
  assert.equal(fx.host.archived.size, 0);

  const nosvc = fixture({ services: () => ({}) });
  t.after(() => rmrf(nosvc.root));
  bind(nosvc, "session-A-aaaaaaaa", "alpha");
  const r = await call(nosvc, "archiveAnchor", { sessionId: "s1", anchorId: "session-A-aaaaaaaa" });
  assert.equal(r.ok, false);
  assert.equal((r as { ok: false; error: { code: string } }).error.code, "ARCHIVE_UNAVAILABLE");

  const noadapter = fixture({ noAdapter: true });
  t.after(() => rmrf(noadapter.root));
  bind(noadapter, "session-A-aaaaaaaa", "alpha");
  const r2 = await call(noadapter, "unarchiveAnchor", { sessionId: "s1", anchorId: "session-A-aaaaaaaa" });
  assert.equal((r2 as { ok: false; error: { code: string } }).error.code, "ARCHIVE_UNAVAILABLE");
  assert.deepEqual(lockFiles(fx), before);
});

test("d33 choice: listRecentAnchors keeps old fields and derives successor_ids live", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  bind(fx, "session-A-aaaaaaaa", "alpha");
  bind(fx, "session-B-bbbbbbbb", "alpha", "session-A-aaaaaaaa");
  const list = listRecentAnchors({ stateDir: fx.stateDir, identitiesDir: fx.identitiesDir });
  const a = list.find((x) => x.anchor_id === "session-A-aaaaaaaa")!;
  assert.equal(a.status, "ok");
  assert.equal(a.title, null);
  assert.deepEqual(a.successor_ids, ["session-B-bbbbbbbb"]);
  assert.deepEqual(list.find((x) => x.anchor_id === "session-B-bbbbbbbb")!.successor_ids, []);
});
