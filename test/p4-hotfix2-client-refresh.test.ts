import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// v0.4.3 hotfix2 Client refresh-storm regression tests.
//
// Loads the shipped bundle in a VM with a tiny hooks runtime + fake document /
// window / clock, and drives the real IdentityPicker and PackSwitcher.
// ---------------------------------------------------------------------------

const CLIENT_PATH = fileURLToPath(new URL("../../client/client.js", import.meta.url));
const SOURCE = fs.readFileSync(CLIENT_PATH, "utf8");

type AnyEl = { type: unknown; props: Record<string, any>; children: unknown[] };

class Runtime {
  states: unknown[] = [];
  refs: unknown[] = [];
  callbackSlots: { deps: unknown[] | undefined; fn: unknown }[] = [];
  effectSlots: { deps: unknown[] | undefined; cleanup: unknown }[] = [];
  pendingEffects: { index: number; fn: () => unknown; deps: unknown[] | undefined }[] = [];
  dirty = false;
  mounted = false;
  tree: AnyEl | null = null;
  comp: ((props: Record<string, unknown>) => AnyEl | null) | null = null;
  props: Record<string, unknown> = {};
  private stateIdx = 0;
  private refIdx = 0;
  private cbIdx = 0;
  private effectIdx = 0;
  React: Record<string, unknown>;
  constructor() {
    const self = this;
    this.React = {
      Fragment: Symbol("Fragment"),
      createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) {
        return { type, props: props ?? {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) };
      },
      useState(init: unknown) {
        const i = self.stateIdx++;
        if (!(i in self.states)) self.states[i] = typeof init === "function" ? (init as () => unknown)() : init;
        const set = (v: unknown) => {
          if (!self.mounted) return;
          const prev = self.states[i];
          const next = typeof v === "function" ? (v as (p: unknown) => unknown)(prev) : v;
          if (!Object.is(next, prev)) { self.states[i] = next; self.dirty = true; }
        };
        return [self.states[i], set];
      },
      useRef(init: unknown) {
        const i = self.refIdx++;
        if (!(i in self.refs)) self.refs[i] = { current: init };
        return self.refs[i];
      },
      useCallback(fn: unknown, deps: unknown[] | undefined) {
        const i = self.cbIdx++;
        const prev = self.callbackSlots[i];
        if (prev && deps && prev.deps && deps.length === prev.deps.length && deps.every((d, k) => Object.is(d, prev.deps![k]))) return prev.fn;
        self.callbackSlots[i] = { deps, fn };
        return fn;
      },
      useEffect(fn: () => unknown, deps?: unknown[]) {
        const i = self.effectIdx++;
        self.pendingEffects.push({ index: i, fn, deps });
      },
    };
  }
  mount(comp: (props: Record<string, unknown>) => AnyEl | null, props: Record<string, unknown>): void {
    this.comp = comp; this.props = props; this.mounted = true; this.dirty = false; this.render();
  }
  render(): void {
    for (let pass = 0; pass < 10; pass++) {
      this.stateIdx = 0; this.refIdx = 0; this.cbIdx = 0; this.effectIdx = 0; this.pendingEffects = [];
      this.tree = this.comp!(this.props);
      const queued = this.pendingEffects; this.pendingEffects = [];
      for (const e of queued) {
        const prev = this.effectSlots[e.index];
        const changed = !prev || !e.deps || !prev.deps || e.deps.length !== prev.deps.length || e.deps.some((d, k) => !Object.is(d, prev.deps![k]));
        if (!changed) continue;
        if (prev && typeof prev.cleanup === "function") { try { (prev.cleanup as () => void)(); } catch { /* ignore */ } }
        this.effectSlots[e.index] = { deps: e.deps, cleanup: e.fn() };
      }
      if (!this.dirty) break;
      this.dirty = false;
    }
  }
  unmount(): void {
    this.mounted = false;
    for (const slot of this.effectSlots) {
      if (slot && typeof slot.cleanup === "function") { try { (slot.cleanup as () => void)(); } catch { /* ignore */ } slot.cleanup = undefined; }
    }
  }
  rerender(props: Record<string, unknown>): void {
    this.props = props;
    this.dirty = true;
    this.render();
  }
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
async function settle(rt: Runtime, rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await tick();
    if (rt.dirty && rt.mounted) { rt.dirty = false; rt.render(); }
    else if (!rt.dirty) return;
  }
}

// --- Fake browser: listeners, timers, clock --------------------------------

interface Listener { type: string; fn: (e: unknown) => void; capture: boolean }

const runtime = new Runtime();
let now = 1_000_000;
const timers = new Map<number, { at: number; fn: () => void }>();
let nextTimerId = 1;
const docListeners: Listener[] = [];
const winListeners: Listener[] = [];

function addListener(list: Listener[], type: string, fn: (e: unknown) => void, capture = false): void {
  if (!list.some((l) => l.type === type && l.fn === fn)) list.push({ type, fn, capture });
}
function removeListener(list: Listener[], type: string, fn: (e: unknown) => void): void {
  const i = list.findIndex((l) => l.type === type && l.fn === fn);
  if (i >= 0) list.splice(i, 1);
}
function fire(list: Listener[], type: string): void {
  for (const l of [...list]) if (l.type === type) l.fn({ type });
}

const fakeDoc: any = {
  head: { appendChild() {}, removeChild() {} },
  createElement() { return { setAttribute() {}, style: {} }; },
  getElementById() { return null; },
  addEventListener(type: string, fn: (e: unknown) => void, capture = false) { addListener(docListeners, type, fn, capture); },
  removeEventListener(type: string, fn: (e: unknown) => void) { removeListener(docListeners, type, fn); },
};
const fakeWin: any = {
  addEventListener(type: string, fn: (e: unknown) => void, capture = false) { addListener(winListeners, type, fn, capture); },
  removeEventListener(type: string, fn: (e: unknown) => void) { removeListener(winListeners, type, fn); },
  innerWidth: 1280, innerHeight: 800,
};

let captured: { id?: string; factory?: (req: (id: string) => unknown) => unknown } | null = null;
const sandbox: any = {
  console,
  window: Object.assign(fakeWin, { __ModuleLoader__: { load(spec: { id?: string; factory?: (req: (id: string) => unknown) => unknown }) { captured = spec; } } }),
  document: fakeDoc,
  setTimeout: (fn: () => void, ms: number) => { const id = nextTimerId++; timers.set(id, { at: now + (ms || 0), fn }); return id; },
  clearTimeout: (id: number) => { timers.delete(id); },
  Date: { now: () => now },
  AbortController,
  Promise,
  Map, Set, Array, Object, JSON, Math, String, Number, Boolean, Error, RegExp, Symbol, Function,
};
// Keep the sandbox's window/document reachable from inside the VM.
vm.runInNewContext(SOURCE, sandbox, { filename: "client/client.js" });
assert.ok(captured, "bundle must call window.__ModuleLoader__.load");
const spec = captured as { id?: string; factory?: (req: (id: string) => unknown) => unknown };
const bundle = spec.factory!((id: string) => {
  if (id === "react") return runtime.React;
  throw new Error(`not found: ${id}`);
}) as { inject: string[]; apply(ctx: unknown): void; __test: Record<string, any> };

let pickerComp: ((props: Record<string, unknown>) => AnyEl | null) | null = null;
let headerComp: ((props: Record<string, unknown>) => AnyEl | null) | null = null;
bundle.apply({
  connection: { rpc: { call: async () => ({ ok: true, value: {} }) } },
  slots: {
    inject: (_slot: string, cb: () => unknown) => { cb(); return () => {}; },
    register: (def: unknown, comp: unknown) => {
      const name = (def as { name?: string }).name;
      if (name === "conversation.hero.options") pickerComp = comp as typeof pickerComp;
      if (name === "conversation.session.header.utilities") headerComp = comp as typeof headerComp;
      return () => {};
    },
  },
});
assert.ok(pickerComp, "identity picker must be registered");
assert.ok(headerComp, "pack switcher must be registered");
const Picker = pickerComp!;
const Switcher = headerComp!;

const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v));
function expand(node: unknown): unknown {
  let cur = node;
  for (let i = 0; i < 8; i++) {
    if (cur && typeof cur === "object" && !Array.isArray(cur) && typeof (cur as AnyEl).type === "function") {
      const el = cur as AnyEl; cur = (el.type as (p: Record<string, unknown>) => unknown)(el.props);
    } else break;
  }
  return cur;
}
function all(tree: unknown, pred: (el: AnyEl) => boolean): AnyEl[] {
  const out: AnyEl[] = [];
  const visit = (node: unknown): void => {
    node = expand(node);
    if (node === null || node === undefined || typeof node !== "object") return;
    if (Array.isArray(node)) { for (const n of node) visit(n); return; }
    const el = node as AnyEl;
    if (pred(el)) out.push(el);
    for (const k of el.children ?? []) visit(k);
  };
  visit(tree);
  return out;
}

// --- Fixtures ---------------------------------------------------------------

const PACKS = [
  { slug: "default", name: "默认", description: "原样人格", isDefault: true },
  { slug: "stern", name: "严厉", description: "说话更直接，少客套", isDefault: false },
];
const alphaItem = { id: "alpha", name: "远", bio: "", summary: "", hue: 210, source: "user", valid: true, persona_packs: PACKS };

function makeState(locked: boolean): Record<string, unknown> {
  return {
    sessionId: "s1",
    selectable: true,
    selection: locked
      ? { source: "locked", mode: "identity", identityId: "alpha", identityName: "远", personaPack: "default", anchorId: null, anchorStatus: null, lockSource: "user", locked: true, boundAt: null, selectedAt: null, error: null }
      : { source: "workspace", mode: "identity", identityId: "alpha", identityName: "远", personaPack: "default", anchorId: null, anchorStatus: null, lockSource: "workspace", locked: false, boundAt: null, selectedAt: null, error: null },
    workspace: { mapped: true, slug: "alpha", identityId: "alpha", identityName: "远", valid: true, error: null },
    overridesWorkspace: false,
    emphasized: false,
    identities: { items: [alphaItem], invalid: [] },
    anchors: [],
  };
}

const T = bundle.__test;

function reset(): void {
  runtime.unmount();
  runtime.states = [];
  runtime.refs = [];
  runtime.callbackSlots = [];
  runtime.effectSlots = [];
  runtime.pendingEffects = [];
  runtime.dirty = false;
  runtime.tree = null;
  docListeners.length = 0;
  winListeners.length = 0;
  timers.clear();
  now = 1_000_000;
  T.catalogCache.entries = {};
}

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

interface Call { endpoint: string; payload: Record<string, unknown> }
function makeRpc(handler: (endpoint: string, payload: Record<string, unknown>) => unknown): { calls: Call[]; call: (channel: string, endpoint: string, payload: Record<string, unknown>) => Promise<unknown> } {
  const calls: Call[] = [];
  return {
    calls,
    async call(_channel: string, endpoint: string, payload: Record<string, unknown>) {
      calls.push({ endpoint, payload: plain(payload) as Record<string, unknown> });
      return handler(endpoint, payload);
    },
  };
}

function mountPicker(rpc: any, props: Record<string, unknown> = {}): void {
  runtime.mount(Picker, { sessionId: "s1", rpc, ...props });
}

function mountSwitcher(rpc: any, props: Record<string, unknown> = {}): void {
  runtime.mount(Switcher, { sessionId: "s1", rpc, ...props });
}

async function advance(ms: number): Promise<void> {
  // Fire due timers in chronological order, letting microtasks settle between.
  const target = now + ms;
  for (let guard = 0; guard < 100; guard++) {
    let dueId: number | null = null;
    let dueAt = Infinity;
    for (const [id, t] of timers) {
      if (t.at <= target && t.at < dueAt) { dueAt = t.at; dueId = id; }
    }
    if (dueId === null) break;
    const t = timers.get(dueId)!;
    timers.delete(dueId);
    now = t.at;
    t.fn();
    await settle(runtime);
  }
  now = target;
}

// ---------------------------------------------------------------------------
// IdentityPicker: workspace snapshot changes only seed, never refetch state
// ---------------------------------------------------------------------------

test("hotfix2 client: IdentityPicker workspace snapshot changes never refetch state (only initial load)", async () => {
  reset();
  const rpc = makeRpc((endpoint) => {
    if (endpoint === "state") return { ok: true, value: makeState(false) };
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  const ws1 = { workspaces: [{ key: "alpha", path: "C:\\work\\alpha" }] };
  mountPicker(rpc, { useWorkspaces: (sel: (s: unknown) => unknown) => sel(ws1) });
  await settle(runtime);
  assert.equal(rpc.calls.filter((c) => c.endpoint === "state").length, 1, "initial load only");
  // Simulate a streaming workspace snapshot changing on every render.
  for (let i = 0; i < 25; i++) {
    const ws = { workspaces: [{ key: "alpha", path: "C:\\work\\alpha" }], tick: i };
    runtime.rerender({ sessionId: "s1", rpc, useWorkspaces: (sel: (s: unknown) => unknown) => sel(ws) });
    await settle(runtime);
  }
  assert.equal(rpc.calls.filter((c) => c.endpoint === "state").length, 1, "wsSnap changes must not trigger state RPC");
  assert.equal(runtime.mounted, true);
});

test("hotfix2 client: IdentityPicker with a cached workspace catalog seeds locally but does not fetch on ws change", async () => {
  reset();
  T.catalogCache.entries["C:\\work\\alpha"] = {
    workspace: { mapped: true, slug: "alpha", identityId: "alpha", identityName: "远", valid: true, error: null },
    identities: { items: [alphaItem], invalid: [] },
  };
  const rpc = makeRpc((endpoint) => {
    if (endpoint === "state") return { ok: true, value: makeState(false) };
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  const ws = { workspaces: [{ key: "alpha", path: "C:\\work\\alpha" }], activeKey: "alpha" };
  mountPicker(rpc, { useWorkspaces: (sel: (s: unknown) => unknown) => sel(ws) });
  await settle(runtime);
  assert.equal(rpc.calls.filter((c) => c.endpoint === "state").length, 1);
  // Another streaming update of wsSnap must neither refetch nor break the seeded UI.
  for (let i = 0; i < 10; i++) {
    runtime.rerender({ sessionId: "s1", rpc, useWorkspaces: (sel: (s: unknown) => unknown) => sel({ ...ws, tick: i }) });
    await settle(runtime);
  }
  assert.equal(rpc.calls.filter((c) => c.endpoint === "state").length, 1);
});

// ---------------------------------------------------------------------------
// PackSwitcher: mount poll once, keydown ignored, pointerdown throttled,
// single-flight, generation cancels old timers.
// ---------------------------------------------------------------------------

test("hotfix2 client: PackSwitcher mount polls at most 8 times, single chain, keydowns add no RPC, stops once locked", async () => {
  reset();
  let locked = false;
  const rpc = makeRpc((endpoint) => {
    if (endpoint === "state") return { ok: true, value: makeState(locked) };
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  mountSwitcher(rpc);
  await settle(runtime);
  assert.equal(rpc.calls.length, 1, "mount starts one poll");
  // Burst of keydowns during polling: must not add RPCs, reset or multiply timers.
  for (let i = 0; i < 30; i++) fire(docListeners, "keydown");
  await settle(runtime);
  assert.equal(rpc.calls.length, 1);
  assert.equal(timers.size, 1, "exactly one poll timer pending");
  // Advance 8 seconds: 8 more polls -> 9 total, then stop (locked stays false).
  await advance(8000);
  assert.equal(rpc.calls.length, 9, "mount + 8 retries = 9");
  assert.equal(timers.size, 0, "polling stops after 8 retries");
  await advance(5000);
  assert.equal(rpc.calls.length, 9, "no further polls");
  // Keydowns after polling ended must not restart anything.
  for (let i = 0; i < 10; i++) fire(docListeners, "keydown");
  await settle(runtime);
  assert.equal(rpc.calls.length, 9, "keydown never starts a refresh or a new poll chain");
  // When state becomes locked, the next poll stops early.
  reset();
  let locked2 = false;
  let n = 0;
  const rpc2 = makeRpc((endpoint) => {
    if (endpoint === "state") { n += 1; if (n >= 3) locked2 = true; return { ok: true, value: makeState(locked2) }; }
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  mountSwitcher(rpc2);
  await settle(runtime);
  await advance(2000);
  assert.equal(rpc2.calls.length, 3, "poll stops once locked");
  assert.equal(timers.size, 0);
});

test("hotfix2 client: PackSwitcher pointerdown is throttled and never overlaps; a queued refresh runs once after settle", async () => {
  reset();
  const pending: { resolve: (v: unknown) => void }[] = [];
  const rpc = makeRpc((endpoint) => {
    if (endpoint === "state") {
      const d = deferred<unknown>();
      pending.push(d);
      return d.promise;
    }
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  mountSwitcher(rpc);
  await settle(runtime);
  assert.equal(pending.length, 1, "mount request in flight");
  // Pointer burst inside the throttle window: no second chain.
  fire(docListeners, "pointerdown");
  now += 100; fire(docListeners, "pointerdown");
  await settle(runtime);
  assert.equal(rpc.calls.length, 1, "pointerdown during in-flight/throttle must not start a second request");
  // Even after the throttle window, while in flight it only queues (no second RPC).
  now += 1000; fire(docListeners, "pointerdown");
  await settle(runtime);
  assert.equal(rpc.calls.length, 1, "no overlapping state RPC");
  // Settle the first (locked) -> the mount poll stops; the queued pointer
  // refresh runs exactly once, after the first request has settled.
  pending.shift()!.resolve({ ok: true, value: makeState(true) });
  await settle(runtime);
  assert.equal(rpc.calls.length, 2, "queued refresh starts only after the previous settles");
  assert.equal(pending.length, 1, "exactly one follow-up request is in flight");
  pending.shift()!.resolve({ ok: true, value: makeState(true) });
  await settle(runtime);
  assert.equal(timers.size, 0, "locked stops the poll");
  assert.ok(all(runtime.tree, (el) => typeof el.props["className"] === "string" && String(el.props["className"]).includes("ai-idp-header-identity")).length >= 1, "locked state renders the switcher");
  // Throttle: two pointerdowns within 400ms -> at most one RPC.
  const before = rpc.calls.length;
  now += 500;
  fire(docListeners, "pointerdown");
  now += 50; fire(docListeners, "pointerdown");
  now += 50; fire(docListeners, "pointerdown");
  await settle(runtime);
  assert.equal(rpc.calls.length, before + 1, "burst within 400ms throttled to one refresh");
  pending.shift()!.resolve({ ok: true, value: makeState(true) });
  await settle(runtime);
  // After 400ms a new pointerdown is allowed.
  now += 450; fire(docListeners, "pointerdown");
  await settle(runtime);
  assert.equal(rpc.calls.length, before + 2);
  pending.shift()!.resolve({ ok: true, value: makeState(true) });
  await settle(runtime);
});

test("hotfix2 client: PackSwitcher focus refresh does not overlap, and unmount cancels timers and listeners", async () => {
  reset();
  let resolveFirst!: (v: unknown) => void;
  const first = new Promise<unknown>((r) => { resolveFirst = r; });
  const rpc = makeRpc((endpoint) => {
    if (endpoint === "state") return first;
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  mountSwitcher(rpc);
  await settle(runtime);
  fire(winListeners, "focus");
  fire(winListeners, "focus");
  await settle(runtime);
  assert.equal(rpc.calls.length, 1, "focus while in flight is merged, not a second RPC");
  resolveFirst({ ok: true, value: makeState(true) });
  await settle(runtime);
  assert.equal(timers.size, 0);
  // Unmount: no timers, no listeners left, in-flight poll response is ignored.
  runtime.unmount();
  assert.equal(timers.size, 0, "unmount clears pending timer");
  assert.equal(docListeners.filter((l) => l.type === "pointerdown").length, 0);
  assert.equal(winListeners.filter((l) => l.type === "focus").length, 0);
  assert.equal(docListeners.filter((l) => l.type === "keydown").length, 0, "no keydown listener registered");
});

test("hotfix2 client: PackSwitcher ignores an old poll generation's late response after remount/session change", async () => {
  reset();
  const pending: { resolve: (v: unknown) => void }[] = [];
  const rpc = makeRpc((endpoint) => {
    if (endpoint === "state") {
      if (pending.length < 2) { const d = deferred<unknown>(); pending.push(d); return d.promise; }
      return { ok: true, value: makeState(false) };
    }
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  mountSwitcher(rpc, { sessionId: "s1" });
  await settle(runtime);
  assert.equal(pending.length, 1);
  // Change sessionId: effect cleanup clears old timer; new mount starts its own single chain.
  runtime.rerender({ sessionId: "s2", rpc });
  await settle(runtime);
  assert.equal(pending.length, 2, "new session gets one fresh initial poll");
  // Resolve the stale s1 request: it must not schedule another timer for s1.
  pending[0]!.resolve({ ok: true, value: makeState(false) });
  await settle(runtime);
  assert.equal(timers.size, 0, "stale s1 resolution must not schedule a poll timer");
  // Let s2 settle unlocked: its chain schedules exactly one timer.
  pending[1]!.resolve({ ok: true, value: makeState(false) });
  await settle(runtime);
  assert.equal(timers.size, 1, "only the s2 poll chain holds a timer");
  await advance(8000);
  assert.equal(rpc.calls.length, 9 + 1, "s2 mount + 8 retries; no rounds from the stale s1 chain");
  assert.equal(timers.size, 0, "s2 polling stops after 8 retries");
  assert.equal(rpc.calls.filter((c) => c.payload["sessionId"] === "s2").length, 9);
  // s1 never ran again: payloads must all be s2 after the switch.
  assert.equal(rpc.calls.filter((c) => c.payload["sessionId"] === "s1").length, 1, "stale session never re-polled");
});
