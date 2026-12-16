import test from "node:test";
import assert from "node:assert/strict";
import { HostSessionsAdapter, type HostSessionServices, type HostSessionSnapshot } from "../src/dsh/host-sessions.js";

// ---------------------------------------------------------------------------
// v0.4.3 hotfix2: snapshot TTL cache + single-flight + bounded readSession
// concurrency + invalidate + caller-abort isolation.
// ---------------------------------------------------------------------------

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const userEv = (text: string) => ({
  type: "user/message",
  data: { role: "user", content: [{ type: "text", text }], source: { kind: "user" } },
});

interface Counters {
  titles: number;
  list: number;
  follow: number;
  reads: string[];
  signals: AbortSignal[];
}

interface HostOpts {
  failTitles?: boolean;
  failFollow?: boolean;
  readDelayMs?: number;
  /** Optional controllable gate for readSession calls. */
  gate?: () => Promise<void>;
  titleGate?: () => Promise<void>;
  ttlMs?: number;
  degradedTtlMs?: number;
}

function makeHost(opts: HostOpts = {}) {
  const c: Counters = { titles: 0, list: 0, follow: 0, reads: [], signals: [] };
  const services: HostSessionServices = {
    sessionQuery: {
      readTitleSnapshots: async (ids: string[], signal?: AbortSignal) => {
        c.titles += 1;
        if (signal) c.signals.push(signal);
        if (opts.titleGate) await opts.titleGate();
        if (opts.failTitles) throw new Error("title store down");
        return ids.map((id) => ({
          sessionId: id,
          status: "fulfilled",
          value: { title: { title: `title-${id}`, updatedAt: Date.parse("2026-12-10T08:00:00Z") } },
        }));
      },
      listSessions: async (signal?: AbortSignal) => {
        c.list += 1;
        if (signal) c.signals.push(signal);
        return [{ header: { id: "a", createdAt: 1, origin: "subagent" } }];
      },
      readSession: async (id: string, signal?: AbortSignal) => {
        c.reads.push(id);
        if (signal) c.signals.push(signal);
        if (opts.gate) await opts.gate();
        if (opts.readDelayMs) await sleep(opts.readDelayMs);
        return { events: [userEv(`question-${id}`)] };
      },
    },
    workspaceController: {
      archiveSession: async ({ sessionId }: { sessionId: string }) => {
        archived.add(sessionId);
        return { archivedSessionIds: [...archived] };
      },
      unarchiveSession: async ({ sessionId }: { sessionId: string }) => {
        archived.delete(sessionId);
        return { archivedSessionIds: [...archived] };
      },
      follow: () => {
        c.follow += 1;
        if (opts.failFollow) throw new Error("follow unavailable");
        return (async function* () {
          yield { type: "baseline", value: { archivedSessionIds: [...archived] } };
        })();
      },
    },
  };
  const archived = new Set<string>();
  const adapter = new HostSessionsAdapter({
    getServices: () => services,
    timeoutMs: 500,
    snapshotTtlMs: opts.ttlMs ?? 2000,
    degradedSnapshotTtlMs: opts.degradedTtlMs ?? 200,
  });
  return { adapter, c, services, archived };
}

test("hotfix2 host: two snapshots within TTL share one round of Host calls; ids are canonicalised", async () => {
  const h = makeHost();
  const ids = ["s-b", "s-a", "s-c"];
  const s1 = await h.adapter.snapshot(ids, undefined);
  const s2 = await h.adapter.snapshot(["s-a", "s-c", "s-b", "s-a"], undefined);
  assert.equal(h.c.titles, 1);
  assert.equal(h.c.list, 1);
  assert.equal(h.c.follow, 1);
  assert.deepEqual([...h.c.reads].sort(), ["s-a", "s-b", "s-c"]);
  assert.equal(h.c.reads.length, 3);
  assert.equal(s1.titles.get("s-a"), "title-s-a");
  assert.equal(s2.gists.get("s-b"), "用户问：question-s-b");
  assert.equal(s2.archived?.size, 0);
  // A different id set is a different key and does recompute.
  await h.adapter.snapshot(["s-a"], undefined);
  assert.equal(h.c.titles, 2);
  assert.equal(h.c.reads.length, 4);
});

test("hotfix2 host: 5 concurrent snapshots single-flight to one set of Host calls", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let gated = false;
  const h = makeHost({ titleGate: () => (gated ? Promise.resolve() : (gated = true, gate)) });
  const ids = ["x1", "x2", "x3"];
  const pending = Array.from({ length: 5 }, () => h.adapter.snapshot(ids, undefined));
  release();
  const all = await Promise.all(pending);
  assert.equal(h.c.titles, 1);
  assert.equal(h.c.list, 1);
  assert.equal(h.c.follow, 1);
  assert.equal(h.c.reads.length, 3);
  for (const s of all) {
    assert.equal(s.titles.get("x1"), "title-x1");
    assert.equal(s.gists.get("x2"), "用户问：question-x2");
    assert.equal(s.warnings.length, 0);
  }
  // Each caller gets its own Map instances, not the shared cached object.
  assert.notEqual(all[0]!.titles, all[1]!.titles);
  assert.notEqual(all[0]!.gists, all[1]!.gists);
});

test("hotfix2 host: TTL expiry recomputes; degraded snapshots use the shorter TTL", async () => {
  const h = makeHost({ ttlMs: 120, degradedTtlMs: 40 });
  await h.adapter.snapshot(["a"], undefined);
  await h.adapter.snapshot(["a"], undefined);
  assert.equal(h.c.titles, 1, "healthy snapshot is cached within its TTL");
  await sleep(150);
  await h.adapter.snapshot(["a"], undefined);
  assert.equal(h.c.titles, 2, "TTL expiry recomputes");

  // Make titles fail -> degraded snapshot (warnings) with degradedSnapshotTtlMs=200.
  const h2 = makeHost({ failTitles: true, ttlMs: 2000, degradedTtlMs: 40 });
  const d1 = await h2.adapter.snapshot(["a"], undefined);
  assert.equal(d1.warnings.length, 1);
  assert.match(d1.warnings[0]!, /readTitleSnapshots failed/);
  await h2.adapter.snapshot(["a"], undefined);
  assert.equal(h2.c.titles, 1, "degraded snapshot is cached too (no stampede on failure)");
  await sleep(80);
  await h2.adapter.snapshot(["a"], undefined);
  assert.equal(h2.c.titles, 2, "degraded TTL is shorter than the healthy TTL");
  // Still never throws; still reports degraded result.
  assert.equal(h2.c.reads.length, 2);
});

test("hotfix2 host: timeout failure is cached as warnings and snapshot never throws", async () => {
  const h = makeHost({ titleGate: () => new Promise(() => {}) });
  const started = Date.now();
  const s = await h.adapter.snapshot(["a"], undefined);
  assert.ok(Date.now() - started < 1500);
  assert.ok(s.warnings.some((w) => w.includes("readTitleSnapshots failed (timeout)")));
  assert.equal(s.archived instanceof Set, true, "follow still succeeded");
  await h.adapter.snapshot(["a"], undefined);
  assert.equal(h.c.titles, 1, "a timed-out snapshot is not re-issued within the degraded TTL");
});

test("hotfix2 host: invalidate() clears cache and aborts in-flight work so it cannot repopulate the cache", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let gated = false;
  const h = makeHost({ titleGate: () => (gated ? Promise.resolve() : (gated = true, gate)) });
  const p1 = h.adapter.snapshot(["a"], undefined);
  await sleep(10);
  h.adapter.invalidate();
  release();
  const s1 = await p1;
  assert.ok(s1.warnings.length >= 0);
  // The in-flight result was invalidated: the next call must hit the Host again.
  const s2 = await h.adapter.snapshot(["a"], undefined);
  assert.equal(h.c.titles, 2);
  assert.equal(s2.titles.get("a"), "title-a");
  // And after a completed cached snapshot, invalidate forces a refresh.
  h.adapter.invalidate();
  await h.adapter.snapshot(["a"], undefined);
  assert.equal(h.c.titles, 3);
});

test("hotfix2 host: successful archive/unarchive invalidate the snapshot cache", async () => {
  const h = makeHost();
  await h.adapter.snapshot(["a", "b"], undefined);
  let s = await h.adapter.snapshot(["a", "b"], undefined);
  assert.equal(s.archived?.has("a"), false);
  assert.equal(h.c.follow, 1);

  const written = await h.adapter.archive("a", undefined);
  assert.deepEqual([...(written ?? [])], ["a"]);
  s = await h.adapter.snapshot(["a", "b"], undefined);
  assert.equal(h.c.follow, 2, "cache was cleared by the archive write");
  assert.equal(s.archived?.has("a"), true);
  assert.equal(s.archived?.has("b"), false);

  await h.adapter.unarchive("a", undefined);
  s = await h.adapter.snapshot(["a", "b"], undefined);
  assert.equal(h.c.follow, 3);
  assert.equal(s.archived?.has("a"), false);
});

test("hotfix2 host: mutating a returned snapshot does not affect the cached copy", async () => {
  const h = makeHost();
  const ids = ["a", "b"];
  const first = await h.adapter.snapshot(ids, undefined);
  first.titles.set("a", "HACKED");
  first.titles.delete("b");
  first.gists.clear();
  first.lastActive.clear();
  first.subagentIds.clear();
  first.warnings.push("mutated");
  first.archived?.add("b");
  const second = await h.adapter.snapshot(ids, undefined);
  assert.equal(h.c.titles, 1, "still served from cache");
  assert.equal(second.titles.get("a"), "title-a");
  assert.equal(second.titles.get("b"), "title-b");
  assert.equal(second.gists.get("a"), "用户问：question-a");
  assert.equal(second.lastActive.get("a"), "2026-12-10T08:00:00.000Z");
  assert.equal(second.warnings.length, 0);
  assert.equal(second.archived?.has("b"), false);
  assert.equal(second.subagentIds.size, 1, "listSessions marked 'a' as subagent");
});

test("hotfix2 host: readSession concurrency is bounded to 4 per snapshot", async () => {
  let inFlight = 0;
  let peak = 0;
  const h = makeHost({
    gate: async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await sleep(15);
      inFlight -= 1;
    },
  });
  const ids = Array.from({ length: 10 }, (_, i) => `id-${String(i).padStart(2, "0")}`);
  const s = await h.adapter.snapshot(ids, undefined);
  assert.equal(h.c.reads.length, 10);
  assert.equal(s.gists.size, 10);
  assert.ok(peak <= 4, `readSession peak concurrency ${peak} must be <= 4`);
  assert.equal(peak, 4, "should actually use the allowed concurrency");
});

test("hotfix2 host: an aborted caller detaches without cancelling other waiters; last waiter abort cancels the shared request", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let gated = false;
  const h = makeHost({ titleGate: () => (gated ? Promise.resolve() : (gated = true, gate)) });
  const acA = new AbortController();
  const acB = new AbortController();
  const pA = h.adapter.snapshot(["a"], acA.signal);
  const pB = h.adapter.snapshot(["a"], acB.signal);
  await sleep(10);
  acA.abort();
  const sA = await pA;
  assert.ok(sA.warnings.includes("snapshot aborted"));
  assert.equal(sA.titles.size, 0);
  assert.equal(h.c.titles, 1);
  // B's shared work must not have been aborted by A leaving.
  assert.ok(h.c.signals.every((sig) => !sig.aborted), "no underlying signal aborted while B still waits");
  release();
  const sB = await pB;
  assert.equal(sB.titles.get("a"), "title-a");
  assert.equal(sB.gists.get("a"), "用户问：question-a");
  assert.equal(sB.warnings.length, 0);

  // Now: two waiters, both abort -> the shared work is aborted.
  const h2 = makeHost({ titleGate: () => new Promise(() => {}) });
  const a1 = new AbortController();
  const a2 = new AbortController();
  const q1 = h2.adapter.snapshot(["z"], a1.signal);
  const q2 = h2.adapter.snapshot(["z"], a2.signal);
  await sleep(10);
  a1.abort();
  const r1 = await q1;
  assert.ok(r1.warnings.includes("snapshot aborted"));
  assert.ok(h2.c.signals.every((sig) => !sig.aborted));
  a2.abort();
  const r2 = await q2;
  assert.ok(r2.warnings.includes("snapshot aborted"));
  assert.ok(h2.c.signals.length >= 1 && h2.c.signals.every((sig) => sig.aborted), "last waiter abort cancels shared signal");
  // An already-aborted signal returns immediately without any Host call.
  const before = h2.c.titles;
  const s3 = await h2.adapter.snapshot(["z"], a2.signal);
  assert.ok(s3.warnings.includes("snapshot aborted"));
  assert.equal(h2.c.titles, before);
});

test("hotfix2 host: an explicit archivedOverride bypasses the cache and is not stored", async () => {
  const h = makeHost();
  await h.adapter.snapshot(["a"], undefined);
  const override = new Set(["a"]);
  const withOverride = await h.adapter.snapshot(["a"], undefined, override);
  assert.equal(withOverride.archived, override);
  assert.equal(h.c.follow, 1, "override path replaces follow() baseline read");
  // Cached baseline remains untouched, and the override set is not cached.
  override.add("zzz");
  const again = await h.adapter.snapshot(["a"], undefined);
  assert.equal(again.archived?.has("zzz"), false);
  assert.equal(h.c.follow, 1);
  assert.equal(h.c.titles, 2, "override call recomputed instead of hitting the cache");
});

test("hotfix2 host: includeGists=false skips readSession and does not poison the cached snapshot", async () => {
  const h = makeHost();
  const metaOnly = await h.adapter.snapshot(["a", "b"], undefined, undefined, false);
  assert.equal(h.c.reads.length, 0, "detail path already read the anchor's events itself");
  assert.equal(metaOnly.gists.size, 0);
  assert.equal(metaOnly.titles.get("a"), "title-a");
  const full = await h.adapter.snapshot(["a", "b"], undefined);
  assert.deepEqual([...h.c.reads].sort(), ["a", "b"]);
  assert.ok(full.gists.get("a")?.includes("question-a"));
});
