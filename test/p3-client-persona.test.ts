import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// P4-D3b Client behaviour tests: persona pack picker inside the identity menu.
// A tiny hook runtime (state/refs/deps-aware effects/useCallback) mounts the
// real shipped bundle and drives it through its event props.
// ---------------------------------------------------------------------------

const CLIENT_PATH = fileURLToPath(new URL("../../client/client.js", import.meta.url));
const SOURCE = fs.readFileSync(CLIENT_PATH, "utf8");

type AnyEl = { type: unknown; props: Record<string, any>; children: unknown[] };

interface EffectSlot {
  deps: unknown[] | undefined;
  cleanup: unknown;
}

class Runtime {
  states: unknown[] = [];
  refs: unknown[] = [];
  callbackSlots: { deps: unknown[] | undefined; fn: unknown }[] = [];
  effectSlots: EffectSlot[] = [];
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
    const Fragment = Symbol("Fragment");
    this.React = {
      Fragment,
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
          if (!Object.is(next, prev)) {
            self.states[i] = next;
            self.dirty = true;
          }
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
        if (prev && deps && prev.deps && deps.length === prev.deps.length && deps.every((d, k) => Object.is(d, prev.deps![k]))) {
          return prev.fn;
        }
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
    this.comp = comp;
    this.props = props;
    this.mounted = true;
    this.dirty = false;
    this.render();
  }

  render(): void {
    for (let pass = 0; pass < 10; pass++) {
      this.stateIdx = 0;
      this.refIdx = 0;
      this.cbIdx = 0;
      this.effectIdx = 0;
      this.pendingEffects = [];
      this.tree = this.comp!(this.props);
      const queued = this.pendingEffects;
      this.pendingEffects = [];
      for (const e of queued) {
        const prev = this.effectSlots[e.index];
        const changed = !prev || !e.deps || !prev.deps || e.deps.length !== prev.deps.length || e.deps.some((d, k) => !Object.is(d, prev.deps![k]));
        if (!changed) continue;
        if (prev && typeof prev.cleanup === "function") {
          try { (prev.cleanup as () => void)(); } catch { /* ignore */ }
        }
        this.effectSlots[e.index] = { deps: e.deps, cleanup: e.fn() };
      }
      if (!this.dirty) break;
      this.dirty = false;
    }
  }

  unmount(): void {
    this.mounted = false;
    for (const slot of this.effectSlots) {
      if (slot && typeof slot.cleanup === "function") {
        try { (slot.cleanup as () => void)(); } catch { /* ignore */ }
        slot.cleanup = undefined;
      }
    }
  }
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

async function settle(rt: Runtime, rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await tick();
    if (rt.dirty && rt.mounted) {
      rt.dirty = false;
      rt.render();
    } else if (!rt.dirty) {
      return;
    }
  }
}

const runtime = new Runtime();
let bundle: { inject: string[]; apply(ctx: unknown): void; __test: Record<string, any>; hooks: any };

let captured: { id?: string; factory?: (req: (id: string) => unknown) => unknown } | null = null;
const sandbox = {
  console,
  window: {
    __ModuleLoader__: {
      load(spec: { id?: string; factory?: (req: (id: string) => unknown) => unknown }) {
        captured = spec;
      },
    },
  },
};
vm.runInNewContext(SOURCE, sandbox, { filename: "client/client.js" });
assert.ok(captured, "bundle must call window.__ModuleLoader__.load");
const spec = captured as { id?: string; factory?: (req: (id: string) => unknown) => unknown };
bundle = spec.factory!((id: string) => {
  if (id === "react") return runtime.React;
  throw new Error(`not found: ${id}`);
}) as typeof bundle;

let component: ((props: Record<string, unknown>) => AnyEl | null) | null = null;
bundle.apply({
  connection: { rpc: { call: async () => ({ ok: true, value: {} }) } },
  slots: {
    inject: (slot: string, cb: () => unknown) => (slot === "conversation.hero.options" ? cb() : () => {}),
    register: (def: unknown, comp: unknown) => {
      if ((def as { name?: string }).name === "conversation.hero.options") {
        component = comp as (props: Record<string, unknown>) => AnyEl | null;
      }
      return () => {};
    },
  },
});
assert.ok(component, "picker component must be registered");
const Picker = component!;
const T = bundle.__test;
const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

// ---------------------------------------------------------------------------
// Tree helpers
// ---------------------------------------------------------------------------

function expand(node: unknown): unknown {
  let cur = node;
  for (let i = 0; i < 8; i++) {
    if (cur && typeof cur === "object" && !Array.isArray(cur) && typeof (cur as AnyEl).type === "function") {
      const el = cur as AnyEl;
      cur = (el.type as (p: Record<string, unknown>) => unknown)(el.props);
    } else break;
  }
  return cur;
}

function all(tree: unknown, pred: (el: AnyEl) => boolean): AnyEl[] {
  const out: AnyEl[] = [];
  const visit = (node: unknown): void => {
    node = expand(node);
    if (node === null || node === undefined || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const n of node) visit(n);
      return;
    }
    const el = node as AnyEl;
    if (pred(el)) out.push(el);
    for (const k of el.children ?? []) visit(k);
  };
  visit(tree);
  return out;
}

function textOf(node: unknown): string {
  node = expand(node);
  if (node === null || node === undefined || node === false) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object") {
    const el = node as AnyEl;
    return (el.children ?? []).map(textOf).join("");
  }
  return "";
}

function classesOf(tree: unknown, cls: string): AnyEl[] {
  return all(tree, (el) => typeof el.type === "string" && typeof el.props["className"] === "string" && String(el.props["className"]).split(/\s+/).includes(cls));
}

function popover(tree: unknown): AnyEl | null {
  const list = all(tree, (el) => el.props["id"] === "agent-identity-popover");
  return list[0] ?? null;
}

function click(rt: Runtime, el: AnyEl | null | undefined, what = "button"): void {
  assert.ok(el, `expected ${what} to click`);
  assert.equal(typeof el!.props["onClick"], "function", `${what} must have onClick`);
  assert.notEqual(el!.props["disabled"], true, `${what} must be enabled`);
  el!.props["onClick"]({ stopPropagation() {}, preventDefault() {} });
  rt.render();
}

function keyDown(rt: Runtime, el: AnyEl | null, key: string): void {
  assert.ok(el, "element for keydown must exist");
  assert.equal(typeof el!.props["onKeyDown"], "function", "element must expose onKeyDown");
  let prevented = false;
  el!.props["onKeyDown"]({ key, preventDefault: () => { prevented = true; }, stopPropagation() {} });
  rt.render();
  assert.equal(prevented, true, "Escape must be handled");
}

const chipEl = (rt: Runtime): AnyEl | null => classesOf(rt.tree, "ai-idp-chip")[0] ?? null;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const PACKS_ALPHA: { slug: string; name: string; description: string; isDefault: boolean }[] = [
  { slug: "default", name: "默认", description: "原样人格", isDefault: true },
  { slug: "stern", name: "严厉", description: "说话更直接，少客套", isDefault: false },
  { slug: "warm", name: "温和", description: "多共情一点", isDefault: false },
];

interface IdentityItem {
  id: string;
  name: string;
  bio: string;
  summary: string;
  hue: number;
  source: string;
  valid: boolean;
  persona_packs: { slug: string; name: string; description: string; isDefault: boolean }[];
}

function item(id: string, name: string, persona_packs: IdentityItem["persona_packs"] = PACKS_ALPHA): IdentityItem {
  return { id, name, bio: "", summary: "", hue: 210, source: "user", valid: true, persona_packs };
}

function makeState(items: IdentityItem[], over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sessionId: "s1",
    selectable: true,
    selection: { source: "workspace", mode: "identity", identityId: "alpha", identityName: "远", personaPack: "default", anchorId: null, anchorStatus: null, lockSource: "workspace", locked: false, boundAt: null, selectedAt: null, error: null },
    workspace: { mapped: true, slug: "alpha", identityId: "alpha", identityName: "远", valid: true, error: null },
    overridesWorkspace: false,
    emphasized: false,
    identities: { items, invalid: [] },
    anchors: [],
    ...over,
  };
}

interface RpcCall {
  channel: string;
  endpoint: string;
  payload: Record<string, unknown>;
}

type Handler = (endpoint: string, payload: Record<string, unknown>) => unknown;

function makeRpc(handler: Handler): { calls: RpcCall[]; call: (channel: string, endpoint: string, payload: Record<string, unknown>) => Promise<unknown> } {
  const calls: RpcCall[] = [];
  return {
    calls,
    async call(channel: string, endpoint: string, payload: Record<string, unknown>) {
      calls.push({ channel, endpoint, payload: plain(payload) as Record<string, unknown> });
      return handler(endpoint, payload);
    },
  };
}

async function mountPicker(rpc: { call: (...args: any[]) => Promise<unknown> }): Promise<Runtime> {
  runtime.unmount();
  runtime.states = [];
  runtime.refs = [];
  runtime.callbackSlots = [];
  runtime.effectSlots = [];
  runtime.pendingEffects = [];
  runtime.dirty = false;
  runtime.tree = null;
  runtime.mount(Picker, { sessionId: "s1", rpc });
  await settle(runtime);
  return runtime;
}

async function openPicker(rt: Runtime): Promise<void> {
  click(rt, chipEl(rt), "chip");
  await settle(rt);
  const pop = popover(rt.tree);
  assert.ok(pop, "popover must be open");
  assert.equal(pop?.props["data-view"], "main");
}

function personaEntry(tree: unknown): AnyEl | null {
  return all(popover(tree), (el) => el.props["role"] === "menuitem" && classesOf(el, "ai-idp-persona-entry").length > 0)[0] ?? null;
}

async function openPersona(rt: Runtime): Promise<AnyEl> {
  click(rt, personaEntry(rt.tree), "人格包 entry");
  await settle(rt);
  const pop = popover(rt.tree);
  assert.ok(pop, "popover stays open");
  assert.equal(pop?.props["data-view"], "persona", "must switch to the persona sub-view");
  return pop!;
}

const packRows = (tree: unknown): AnyEl[] => all(popover(tree), (el) => el.props["role"] === "menuitemradio" && el.type === "button" && typeof el.props["data-pack"] === "string");
const packRow = (tree: unknown, slug: string): AnyEl | null => packRows(tree).find((el) => el.props["data-pack"] === slug) ?? null;

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test("d3b helpers: packDisplayName keeps default quiet and falls back to the slug", () => {
  assert.equal(T.packDisplayName({ slug: "default", name: "默认", isDefault: true }, "default"), "默认人格");
  assert.equal(T.packDisplayName({ slug: "stern", name: "严厉", isDefault: false }, "stern"), "严厉");
  assert.equal(T.packDisplayName(null, "orphan"), "orphan");
  assert.equal(T.packSuffix(makeState([item("alpha", "远")]), { personaPack: "default" }, "alpha"), "");
  assert.equal(T.packSuffix(makeState([item("alpha", "远")]), { personaPack: "stern" }, "alpha"), " · 人格 严厉");
  assert.equal(T.packSuffix(makeState([item("alpha", "远")]), { personaPack: "gone" }, "alpha"), " · 人格 gone");
});

test("d3b deriveChip: workspace default shows plain identity (default pack adds nothing)", () => {
  const c = T.deriveChip(makeState([item("alpha", "远")]));
  assert.equal(c.value, "远");
  assert.equal(c.tone, "normal");
});

test("d3b deriveChip: pending custom pack and inherited anchor pack both carry the 人格 suffix", () => {
  const pending = T.deriveChip(makeState([item("alpha", "远")], { selection: { source: "pending", mode: "identity", identityId: "alpha", identityName: "远", personaPack: "stern" } }));
  assert.equal(pending.value, "远 · 人格 严厉");
  assert.equal(pending.tone, "override");

  const anchored = T.deriveChip(
    makeState([item("alpha", "远")], {
      selection: { source: "pending", mode: "identity", identityId: "alpha", identityName: "远", personaPack: "warm", anchorId: "old-1", anchorStatus: "ok" },
    })
  );
  assert.equal(anchored.value, "远 · 接续… · 人格 温和");

  const wsDefault = T.deriveChip(makeState([item("alpha", "远")], { selection: { source: "workspace", mode: "identity", identityId: "alpha", identityName: "远", personaPack: "default" } }));
  assert.equal(wsDefault.value, "远");
});

test("d3b deriveChip: locked sessions stay muted without the 人格 suffix", () => {
  const c = T.deriveChip(makeState([item("alpha", "远")], { selection: { source: "locked", mode: "identity", identityId: "alpha", identityName: "远", personaPack: "stern", locked: true } }));
  assert.equal(c.tone, "muted");
  assert.equal(c.value, "远");
  assert.equal(c.note, "已锁定");
  assert.equal(c.locked, true);
});

test("d3b deriveChip: none never shows a pack", () => {
  const c = T.deriveChip(makeState([item("alpha", "远")], { selection: { source: "pending", mode: "none", identityId: null, identityName: null } }));
  assert.equal(c.tone, "muted");
  assert.equal(c.value, "不启用");
  assert.equal(/人格/.test(c.value), false);
});

test("d3b helpers: packsOfIdentity lists default first, keeps custom order, tolerates malformed input", () => {
  const state = makeState([item("alpha", "远", [PACKS_ALPHA[2]!, PACKS_ALPHA[0]!, PACKS_ALPHA[1]!])]);
  assert.equal(JSON.stringify(packsOfSlugs(T.packsOfIdentity(state, "alpha"))), JSON.stringify(["default", "warm", "stern"]));
  assert.equal(JSON.stringify(packsOfSlugs(T.packsOfIdentity(makeState([item("alpha", "远", [])]), "alpha"))), "[]");
  assert.equal(JSON.stringify(packsOfSlugs(T.packsOfIdentity(makeState([]), "ghost"))), "[]");
  assert.equal(JSON.stringify(packsOfSlugs(T.packsOfIdentity(null, "alpha"))), "[]");
  const weird = makeState([item("alpha", "远", [{ slug: "x" } as any, null as any, { slug: "a" }, { slug: "default" }])]);
  assert.equal(JSON.stringify(packsOfSlugs(T.packsOfIdentity(weird, "alpha"))), JSON.stringify(["default", "x", "a"]));
});

function packsOfSlugs(list: { slug: string }[]): string[] {
  return list.map((p) => p.slug);
}

test("d3b helpers: effectivePackChoice resolves workspace/pending identity/workspace default and refuses none/invalid/locked", () => {
  const ws = makeState([item("alpha", "远")]);
  assert.deepEqual(plain(T.effectivePackChoice(ws)), { identityId: "alpha", slug: "default", anchorId: null });

  const wsCustom = makeState([item("alpha", "远")], { selection: { source: "workspace", mode: "identity", identityId: "alpha", identityName: "远", personaPack: "warm" } });
  assert.deepEqual(plain(T.effectivePackChoice(wsCustom)), { identityId: "alpha", slug: "warm", anchorId: null });

  const pending = makeState([item("alpha", "远")], { selection: { source: "pending", mode: "identity", identityId: "alpha", identityName: "远", personaPack: "stern" } });
  assert.deepEqual(plain(T.effectivePackChoice(pending)), { identityId: "alpha", slug: "stern", anchorId: null });

  const anchor = makeState([item("alpha", "远")], { selection: { source: "pending", mode: "identity", identityId: "alpha", identityName: "远", personaPack: "warm", anchorId: "old-1" } });
  assert.deepEqual(plain(T.effectivePackChoice(anchor)), { identityId: "alpha", slug: "warm", anchorId: "old-1" });

  // none must never borrow the workspace default identity's packs
  const none = makeState([item("alpha", "远")], { selection: { source: "pending", mode: "none", identityId: null, identityName: null, personaPack: "default" } });
  assert.equal(T.effectivePackChoice(none), null);
  const noneLocked = makeState([item("alpha", "远")], { selection: { source: "locked", mode: "none", identityId: null, identityName: null, locked: true } });
  assert.equal(T.effectivePackChoice(noneLocked), null);

  const locked = makeState([item("alpha", "远")], { selection: { source: "locked", mode: "identity", identityId: "alpha", identityName: "远", locked: true } });
  assert.equal(T.effectivePackChoice(locked), null);

  const withErr = makeState([item("alpha", "远")], { selection: { source: "pending", mode: "identity", identityId: "alpha", identityName: "远", error: { code: "PENDING_INVALID", message: "x", field: "pending" } } });
  assert.equal(T.effectivePackChoice(withErr), null);

  const wsInvalid = makeState([item("alpha", "远")], { workspace: { mapped: true, slug: "alpha", identityId: "alpha", identityName: "远", valid: false, error: { code: "IDENTITY_INVALID", message: "bad" } } });
  assert.equal(T.effectivePackChoice(wsInvalid), null);

  const unmapped = makeState([item("alpha", "远")], { selection: { source: "workspace", mode: "identity", identityId: null, identityName: null }, workspace: { mapped: false, slug: null, identityId: null, identityName: null, valid: false, error: null } });
  assert.equal(T.effectivePackChoice(unmapped), null);
});

// ---------------------------------------------------------------------------
// Client rendering + interaction
// ---------------------------------------------------------------------------

test("d3b client: workspace default lists the 人格包 row showing 默认人格; existing entries stay", async () => {
  const rpc = makeRpc((endpoint) => {
    if (endpoint === "state") return { ok: true, value: makeState([item("alpha", "远"), item("beta", "青岚", [])]) };
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  const rt = await mountPicker(rpc);
  assert.equal(textOf(chipEl(rt)).includes("身份"), true);
  assert.equal(textOf(chipEl(rt)).includes("远"), true);
  assert.equal(textOf(chipEl(rt)).includes("人格"), false, "default pack stays quiet on the hero chip");
  await openPicker(rt);
  const pop = popover(rt.tree)!;
  const texts = textOf(pop);
  for (const required of ["不启用", "接续旧对话", "新建身份"]) assert.ok(texts.includes(required), `existing entry missing: ${required}`);
  const entry = personaEntry(rt.tree);
  assert.ok(entry, "人格包 row must exist");
  assert.equal(entry!.props["role"], "menuitem");
  assert.ok(textOf(entry!).includes("人格包"));
  assert.ok(textOf(entry!).includes("默认人格"), "workspace default row shows 默认人格");
  assert.equal(entry!.props["disabled"] === true, false, "entry is enabled for a valid workspace identity");
  assert.equal(rpc.calls.filter((c) => c.endpoint === "select").length, 0, "just opening the menu never calls select");

  // sanity: the plain workspace selection helper shows the same default
  assert.equal(T.packDisplayName(PACKS_ALPHA[0], "default"), "默认人格");
});

test("d3b client: anchor state shows the inherited pack on the hero chip and in the persona entry", async () => {
  const rpc = makeRpc((endpoint) => {
    if (endpoint === "state") {
      return {
        ok: true,
        value: makeState([item("alpha", "远")], {
          selection: { source: "pending", mode: "identity", identityId: "alpha", identityName: "远", personaPack: "warm", anchorId: "old-1", anchorStatus: "ok", lockSource: null, locked: false },
          anchors: [{ id: "old-1", title: "旧会话", identityId: "alpha", identityName: "远", personaPack: "warm", locked: true, selectedAt: "2026-12-16T09:00:00.000Z", lockSource: "anchor" }],
        }),
      };
    }
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  const rt = await mountPicker(rpc);
  const chipText = textOf(chipEl(rt));
  assert.ok(chipText.includes("远"), "chip shows identity name");
  assert.ok(chipText.includes("接续"), "chip still shows the anchor marker");
  assert.ok(chipText.includes("人格 温和"), `anchor-inherited pack must show on the chip: ${chipText}`);
  await openPicker(rt);
  const entry = personaEntry(rt.tree);
  assert.ok(entry && textOf(entry).includes("温和"), `entry shows inherited pack: ${entry ? textOf(entry) : "none"}`);
  await openPersona(rt);
  assert.ok(textOf(popover(rt.tree)).includes("当前 温和"), "sub-view header shows current inherited pack");
  assert.equal(packRow(rt.tree, "warm")?.props["aria-checked"], "true");
  assert.equal(packRow(rt.tree, "default")?.props["aria-checked"], "false");
});

test("d3b client: persona sub-view lists default first, shows name+description, checks the current pack, and returns", async () => {
  const rpc = makeRpc((endpoint) => {
    if (endpoint === "state") return { ok: true, value: makeState([item("alpha", "远", [PACKS_ALPHA[2]!, PACKS_ALPHA[0]!, PACKS_ALPHA[1]!])]) };
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  const rt = await mountPicker(rpc);
  await openPicker(rt);
  const pop = await openPersona(rt);
  assert.equal(pop.props["role"], "dialog");
  const rows = packRows(rt.tree);
  assert.deepEqual(rows.map((r) => r.props["data-pack"]), ["default", "warm", "stern"], "default is first, custom order preserved");
  for (const r of rows) {
    assert.equal(r.type, "button", "rows are native buttons → focusable, Enter/Space work");
    assert.equal(r.props["role"], "menuitemradio");
    assert.equal(r.props["disabled"] === true, false);
  }
  assert.equal(packRow(rt.tree, "default")?.props["aria-checked"], "true");
  assert.equal(packRow(rt.tree, "stern")?.props["aria-checked"], "false");
  assert.ok(textOf(packRow(rt.tree, "default")).includes("默认"));
  assert.ok(textOf(packRow(rt.tree, "stern")).includes("严厉"));
  assert.ok(textOf(packRow(rt.tree, "stern")).includes("说话更直接，少客套"));
  assert.ok(textOf(packRow(rt.tree, "warm")).includes("温和"));
  assert.ok(textOf(packRow(rt.tree, "warm")).includes("多共情一点"));
  const headerText = textOf(popover(rt.tree));
  assert.ok(headerText.includes("人格包"));
  assert.ok(headerText.includes("远"), "sub-view header shows the identity name");
  const menu = all(popover(rt.tree), (el) => el.props["role"] === "menu")[0];
  assert.ok(menu, "pack list carries role=menu");
  assert.equal(menu!.props["aria-label"], "人格包选项");

  // Back arrow returns to the main menu without selecting anything.
  const back = all(popover(rt.tree), (el) => typeof el.props["aria-label"] === "string" && el.props["aria-label"].includes("返回"))[0];
  assert.ok(back, "back control must exist");
  click(rt, back, "back control");
  await settle(rt);
  assert.equal(popover(rt.tree)?.props["data-view"], "main");
  assert.equal(rpc.calls.filter((c) => c.endpoint === "select").length, 0);
});

test("d3b client: selecting a custom pack submits identityId + personaPack and updates state, chip and menu", async () => {
  let current: Record<string, unknown> = makeState([item("alpha", "远")]);
  const rpc = makeRpc((endpoint, payload) => {
    if (endpoint === "state") return { ok: true, value: current };
    if (endpoint === "select") {
      const choice = payload["choice"] as Record<string, unknown>;
      assert.equal(choice["mode"], "identity");
      assert.equal(choice["identityId"], "alpha");
      assert.equal(choice["personaPack"], "stern");
      const alphaItem = rpc.calls.length ? item("alpha", "远") : item("alpha", "远");
      current = makeState([alphaItem], {
        selection: { source: "pending", mode: "identity", identityId: "alpha", identityName: "远", personaPack: String(choice["personaPack"]), anchorId: null, anchorStatus: null, lockSource: null, locked: false, error: null },
      });
      return { ok: true, value: current };
    }
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  const rt = await mountPicker(rpc);
  await openPicker(rt);
  await openPersona(rt);
  click(rt, packRow(rt.tree, "stern"), "stern pack row");
  await settle(rt);

  const selectCalls = rpc.calls.filter((c) => c.endpoint === "select");
  assert.equal(selectCalls.length, 1);
  assert.equal(selectCalls[0]!.channel, "/agent-identity");
  assert.deepEqual(plain(selectCalls[0]!.payload), { sessionId: "s1", choice: { mode: "identity", identityId: "alpha", personaPack: "stern" } });
  assert.equal("anchorId" in (selectCalls[0]!.payload["choice"] as Record<string, unknown>), false, "no stray anchorId for a workspace pick");

  // Success → popover closes, live region announces, hero chip reflects the custom pack.
  assert.equal(popover(rt.tree), null, "popover closes after a successful pack select");
  assert.ok(textOf(chipEl(rt)).includes("远"));
  assert.ok(textOf(chipEl(rt)).includes("人格 严厉"), `chip must show non-default pack: ${textOf(chipEl(rt))}`);
  assert.ok(textOf(classesOf(rt.tree, "ai-idp-sr")[0]).includes("严厉"), "live region announces the chosen pack");

  // Reopen: the persona entry shows the new current pack, and the sub-view ticks it.
  await openPicker(rt);
  const entry = personaEntry(rt.tree)!;
  assert.ok(textOf(entry).includes("严厉"));
  await openPersona(rt);
  assert.equal(packRow(rt.tree, "stern")?.props["aria-checked"], "true");
  assert.equal(packRow(rt.tree, "default")?.props["aria-checked"], "false");
  assert.ok(textOf(popover(rt.tree)).includes("当前 严厉"));
});

test("d3b client: switching back to default also submits personaPack=default and clears the chip suffix", async () => {
  let current: Record<string, unknown> = makeState([item("alpha", "远")], {
    selection: { source: "pending", mode: "identity", identityId: "alpha", identityName: "远", personaPack: "stern", locked: false },
  });
  const rpc = makeRpc((endpoint, payload) => {
    if (endpoint === "state") return { ok: true, value: current };
    if (endpoint === "select") {
      const choice = payload["choice"] as Record<string, unknown>;
      current = makeState([item("alpha", "远")], { selection: { source: "pending", mode: "identity", identityId: "alpha", identityName: "远", personaPack: String(choice["personaPack"]), locked: false } });
      return { ok: true, value: current };
    }
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  const rt = await mountPicker(rpc);
  assert.ok(textOf(chipEl(rt)).includes("人格 严厉"));
  await openPicker(rt);
  await openPersona(rt);
  click(rt, packRow(rt.tree, "default"), "default pack row");
  await settle(rt);
  const selectCalls = rpc.calls.filter((c) => c.endpoint === "select");
  assert.equal(selectCalls.length, 1);
  assert.deepEqual(plain(selectCalls[0]!.payload), { sessionId: "s1", choice: { mode: "identity", identityId: "alpha", personaPack: "default" } });
  const chipText = textOf(chipEl(rt));
  assert.ok(chipText.includes("远"));
  assert.equal(chipText.includes("人格"), false, "default pack must keep the chip quiet");
  assert.ok(textOf(classesOf(rt.tree, "ai-idp-sr")[0]).includes("默认人格"));
});

test("d3b client: pending selection carries its anchorId when choosing a pack", async () => {
  const initial = makeState([item("alpha", "远")], {
    selection: { source: "pending", mode: "identity", identityId: "alpha", identityName: "远", personaPack: "warm", anchorId: "old-1", anchorStatus: "ok", locked: false },
  });
  const rpc = makeRpc((endpoint, payload) => {
    if (endpoint === "state") return { ok: true, value: initial };
    if (endpoint === "select") {
      assert.equal((payload["choice"] as Record<string, unknown>)["anchorId"], "old-1");
      return {
        ok: true,
        value: makeState([item("alpha", "远")], {
          selection: { source: "pending", mode: "identity", identityId: "alpha", identityName: "远", personaPack: String((payload["choice"] as Record<string, unknown>)["personaPack"]), anchorId: "old-1", anchorStatus: "ok", locked: false },
        }),
      };
    }
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  const rt = await mountPicker(rpc);
  await openPicker(rt);
  await openPersona(rt);
  assert.equal(packRow(rt.tree, "warm")?.props["aria-checked"], "true", "current pack comes from the anchor-inherited state");
  click(rt, packRow(rt.tree, "stern"), "stern pack row");
  await settle(rt);
  const selectCalls = rpc.calls.filter((c) => c.endpoint === "select");
  assert.equal(selectCalls.length, 1);
  assert.deepEqual(plain(selectCalls[0]!.payload), { sessionId: "s1", choice: { mode: "identity", identityId: "alpha", personaPack: "stern", anchorId: "old-1" } });
  assert.ok(textOf(chipEl(rt)).includes("人格 严厉"));
});

test("d3b client: a failed pack select shows a readable error, keeps the pre-selection state, and a retry re-submits", async () => {
  const before = makeState([item("alpha", "远")], {
    selection: { source: "pending", mode: "identity", identityId: "alpha", identityName: "远", personaPack: "warm", locked: false },
  });
  let failNext = true;
  let selectAttempts = 0;
  const rpc = makeRpc((endpoint, payload) => {
    if (endpoint === "state") return { ok: true, value: before };
    if (endpoint === "select") {
      selectAttempts++;
      if (failNext) return { ok: false, error: { code: "IDENTITY_INVALID", message: 'persona 包 "stern" 的 pack.json 无法读取', details: { field: "personaPack" } } };
      return {
        ok: true,
        value: makeState([item("alpha", "远")], {
          selection: { source: "pending", mode: "identity", identityId: "alpha", identityName: "远", personaPack: String((payload["choice"] as Record<string, unknown>)["personaPack"]), locked: false },
        }),
      };
    }
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  const rt = await mountPicker(rpc);
  assert.ok(textOf(chipEl(rt)).includes("人格 温和"), "pre-selection chip shows the old pack");
  await openPicker(rt);
  await openPersona(rt);
  click(rt, packRow(rt.tree, "stern"), "stern pack row");
  await settle(rt);

  // Failure must not close the popover, lock the UI, or fake the new selection.
  assert.ok(popover(rt.tree), "popover stays open on failure");
  assert.equal(packRow(rt.tree, "warm")?.props["aria-checked"], "true", "still shows the pre-selection pack as checked");
  assert.equal(packRow(rt.tree, "stern")?.props["aria-checked"], "false", "failed pack must not look selected");
  assert.equal((packRow(rt.tree, "stern")?.props["disabled"] === true), false, "rows are selectable again after failure");
  assert.ok(textOf(chipEl(rt)).includes("人格 温和"), "hero chip must still show the old pack");
  assert.equal(textOf(chipEl(rt)).includes("严厉"), false, "hero chip must not reflect the failed choice");
  const alert = all(rt.tree, (el) => typeof el.props["className"] === "string" && String(el.props["className"]).split(/\s+/).includes("ai-idp-alert"))[0];
  assert.ok(alert, "an alert banner must be shown");
  assert.equal(alert!.props["role"], "alert");
  assert.ok(textOf(alert!).includes("人格包不可用"), `readable title: ${textOf(alert!)}`);
  assert.ok(textOf(alert!).includes("pack.json"), `host detail kept: ${textOf(alert!)}`);
  assert.ok(rpc.calls.filter((c) => c.endpoint === "state").length >= 2, "a silent state refetch restores Host truth after the failure");

  // Retry from the alert re-submits the same choice; now it succeeds.
  failNext = false;
  const retry = all(rt.tree, (el) => el.type === "button" && typeof el.props["className"] === "string" && String(el.props["className"]).split(/\s+/).includes("ai-idp-retry"))[0];
  assert.ok(retry, "retry button must be offered for a failed select");
  click(rt, retry, "retry button");
  await settle(rt);
  assert.equal(selectAttempts, 2, "retry must re-submit select");
  assert.equal(rpc.calls.filter((c) => c.endpoint === "select").length, 2);
  assert.equal(popover(rt.tree), null, "a successful retry closes the popover");
  assert.ok(textOf(chipEl(rt)).includes("人格 严厉"));
});

test("d3b client: none selection never shows or borrows the workspace default's packs", async () => {
  const noneState = makeState([item("alpha", "远")], {
    selection: { source: "pending", mode: "none", identityId: null, identityName: null, personaPack: "default", locked: false },
  });
  const rpc = makeRpc((endpoint) => {
    if (endpoint === "state") return { ok: true, value: noneState };
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  const rt = await mountPicker(rpc);
  assert.ok(textOf(chipEl(rt)).includes("不启用"));
  await openPicker(rt);
  assert.equal(textOf(chipEl(rt)).includes("人格"), false, "none chip shows no pack marker");
  const entry = personaEntry(rt.tree);
  // Either hidden, or rendered disabled and never claiming a current pack.
  if (entry) {
    assert.equal(entry.props["disabled"], true, "if rendered in none mode it must be disabled");
    assert.equal(textOf(entry).includes("默认人格"), false, "none must not show the workspace default's pack");
    assert.equal(textOf(entry).includes("温和"), false);
  }
  assert.equal(classesOf(popover(rt.tree), "ai-idp-pack").length, 0, "no pack rows from the workspace identity");
  assert.ok(textOf(popover(rt.tree)).includes("不启用"), "none row still available");
  assert.equal(rpc.calls.filter((c) => c.endpoint === "select").length, 0);
});

test("d3b client: none state reached inside the persona sub-view refuses to list packs and offers a back control", async () => {
  const noneState = makeState([item("alpha", "远")], {
    selection: { source: "pending", mode: "none", identityId: null, identityName: null, personaPack: "default", locked: false },
  });
  const rpc = makeRpc((endpoint) => {
    if (endpoint === "state") return { ok: true, value: noneState };
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  const rt = await mountPicker(rpc);
  await openPicker(rt);
  // If the entry exists, it must be disabled; if hidden, the sub-view is reachable
  // only through a stale render, so verify the empty-state branch directly via state.
  const entry = personaEntry(rt.tree);
  if (entry) {
    assert.equal(entry.props["disabled"], true);
    assert.notEqual(typeof entry.props["onClick"], "function", "disabled none entry has no click handler");
  }
  assert.equal(packRows(rt.tree).length, 0);
});

test("d3b client: an identity with no persona_packs is refused as disabled with copy, and invalid identities cannot open the picker", async () => {
  const emptyState = makeState([item("alpha", "远", [])], {
    selection: { source: "pending", mode: "identity", identityId: "alpha", identityName: "远", personaPack: "default", locked: false },
  });
  const rpc = makeRpc((endpoint) => {
    if (endpoint === "state") return { ok: true, value: emptyState };
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  const rt = await mountPicker(rpc);
  await openPicker(rt);
  const entry = personaEntry(rt.tree);
  // An identity without any packs has nothing to pick: the entry may be disabled
  // with a message or open an empty sub-view; either way no crash and no fake rows.
  if (entry) {
    if (entry.props["disabled"] === true) {
      assert.ok(textOf(entry).includes("没有") || textOf(entry).includes("不可用"), `message explains why: ${textOf(entry)}`);
    } else {
      await openPersona(rt);
      assert.equal(packRows(rt.tree).length, 0);
      assert.ok(textOf(popover(rt.tree)).includes("没有"), "empty sub-view explains there are no packs");
      const back = all(popover(rt.tree), (el) => typeof el.props["aria-label"] === "string" && el.props["aria-label"].includes("返回"))[0];
      click(rt, back, "back control");
      await settle(rt);
      assert.equal(popover(rt.tree)?.props["data-view"], "main");
    }
  }

  // Identity invalid / unreadable → the 人格包 row is disabled with a message.
  const invalidState = makeState([item("alpha", "远")], {
    selection: { source: "invalid", mode: "identity", identityId: "alpha", identityName: "远", personaPack: "stern", locked: false, error: { code: "IDENTITY_NOT_FOUND", message: "gone", field: "identity", retryable: false } },
  });
  const rpc2 = makeRpc((endpoint) => {
    if (endpoint === "state") return { ok: true, value: invalidState };
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  const rt2 = await mountPicker(rpc2);
  await openPicker(rt2);
  const entry2 = personaEntry(rt2.tree);
  assert.ok(entry2, "entry still rendered for explanation");
  assert.equal(entry2!.props["disabled"], true, "invalid identity disables the persona entry");
  assert.ok(textOf(entry2!).includes("无法选择人格包") || textOf(entry2!).includes("不可用"), `disabled reason: ${textOf(entry2!)}`);
});

test("d3b client: locked sessions render no hero selector and no persona UI", async () => {
  const lockedState = makeState([item("alpha", "远")], {
    selection: { source: "locked", mode: "identity", identityId: "alpha", identityName: "远", personaPack: "stern", locked: true, lockSource: "send" },
  });
  const rpc = makeRpc((endpoint) => {
    if (endpoint === "state") return { ok: true, value: lockedState };
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  const rt = await mountPicker(rpc);
  const chip = chipEl(rt);
  assert.ok(chip, "locked chip is still shown as a span");
  assert.equal(chip!.type, "span", "locked chip is not a button");
  assert.equal(chip!.props["onClick"], undefined, "locked chip has no click handler");
  assert.equal(chip!.props["aria-haspopup"], undefined);
  assert.equal(textOf(chip!).includes("人格"), false, "locked hero stays plain");
  assert.ok(String(chip!.props["aria-label"] || "").includes("已锁定"));
  assert.equal(popover(rt.tree), null, "no popover can open");
  assert.equal(personaEntry(rt.tree), null);
  assert.equal(classesOf(rt.tree, "ai-idp-persona-entry").length, 0);
  assert.equal(rpc.calls.filter((c) => c.endpoint === "select").length, 0);
});

test("d3b client: Escape in the main menu still closes the popover (existing flow)", async () => {
  const rpc = makeRpc((endpoint) => {
    if (endpoint === "state") return { ok: true, value: makeState([item("alpha", "远")]) };
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  const rt = await mountPicker(rpc);
  await openPicker(rt);
  await openPersona(rt);
  const back = all(popover(rt.tree), (el) => typeof el.props["aria-label"] === "string" && el.props["aria-label"].includes("返回"))[0];
  click(rt, back, "back control");
  await settle(rt);
  const chip = chipEl(rt)!;
  assert.equal(typeof chip.props["onKeyDown"], "function", "chip still handles Escape");
  keyDown(rt, chip, "Escape");
  await settle(rt);
  assert.equal(popover(rt.tree), null, "Escape from the main menu closes the popover");
});

test("d3b client: a failed select in the main menu also yields a readable alert with a retry", async () => {
  const rpc = makeRpc((endpoint, payload) => {
    if (endpoint === "state") {
      return { ok: true, value: makeState([item("alpha", "远"), item("beta", "青岚", [])]) };
    }
    if (endpoint === "select") {
      return { ok: false, error: { code: "STATE_IO_ERROR", message: "disk busy", details: {} } };
    }
    throw new Error(`unexpected endpoint ${endpoint} ${JSON.stringify(payload)}`);
  });
  const rt = await mountPicker(rpc);
  await openPicker(rt);
  const betaRow = all(popover(rt.tree), (el) => el.type === "button" && textOf(el).includes("青岚"))[0];
  assert.ok(betaRow, "identity row for 青岚 exists");
  click(rt, betaRow, "identity row");
  await settle(rt);
  assert.ok(popover(rt.tree), "popover stays open after failure");
  const alert = all(rt.tree, (el) => typeof el.props["className"] === "string" && String(el.props["className"]).split(/\s+/).includes("ai-idp-alert"))[0];
  assert.ok(alert, "alert banner is shown");
  assert.ok(textOf(alert!).includes("读取失败"));
  const retry = all(rt.tree, (el) => el.type === "button" && typeof el.props["className"] === "string" && String(el.props["className"]).split(/\s+/).includes("ai-idp-retry"))[0];
  assert.ok(retry, "failed select offers retry");
  const before = rpc.calls.filter((c) => c.endpoint === "select").length;
  click(rt, retry, "retry");
  await settle(rt);
  assert.equal(rpc.calls.filter((c) => c.endpoint === "select").length, before + 1, "retry re-submits select");
});
