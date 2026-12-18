import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// D4b Client behaviour tests: pending definition proposals (list / review / decide).
// A tiny hook runtime with state, refs, deps-aware effects and useCallback
// lets us mount the real shipped bundle and drive it through its event props.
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

async function settle(rt: Runtime, rounds = 8): Promise<void> {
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
let bundle: { inject: string[]; apply(ctx: unknown): void; __test: Record<string, unknown> };

function loadBundle(): typeof bundle {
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
  return spec.factory!((id: string) => {
    if (id === "react") return runtime.React;
    throw new Error(`not found: ${id}`);
  }) as typeof bundle;
}

bundle = loadBundle();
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
const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

// ---------------------------------------------------------------------------
// Tree helpers. Stateless child components (Icon, AlertBlock) are expanded by
// calling them with their props, the way React would render them.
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
  const list = all(tree, (el) => el.props["id"] === "wakefile-popover");
  return list[0] ?? null;
}

function buttonByText(tree: unknown, text: string): AnyEl | null {
  const list = all(tree, (el) => el.type === "button" && textOf(el).trim() === text);
  return list[0] ?? null;
}

function field(tree: unknown, name: string): AnyEl | null {
  const list = all(tree, (el) => (el.type === "input" || el.type === "textarea") && el.props["name"] === name);
  return list[0] ?? null;
}

function setField(rt: Runtime, el: AnyEl | null, value: string): void {
  assert.ok(el, "field to edit must exist");
  assert.equal(typeof el!.props["onChange"], "function", "field must have onChange");
  el!.props["onChange"]({ target: { value } });
  rt.render();
}

function click(rt: Runtime, el: AnyEl | null, what = "button"): void {
  assert.ok(el, `expected ${what} to click`);
  assert.equal(typeof el!.props["onClick"], "function", `${what} must have onClick`);
  assert.notEqual(el!.props["disabled"], true, `${what} must be enabled`);
  el!.props["onClick"]({ stopPropagation() {}, preventDefault() {} });
  rt.render();
}

function submit(rt: Runtime, form: AnyEl | null): void {
  assert.ok(form, "expected a form");
  assert.equal(typeof form!.props["onSubmit"], "function");
  form!.props["onSubmit"]({ preventDefault() {}, stopPropagation() {} });
  rt.render();
}

function currentForm(rt: Runtime): AnyEl {
  const form = classesOf(popover(rt.tree), "ai-idp-form")[0];
  assert.ok(form, "form must exist");
  return form!;
}

function alertText(rt: Runtime): string {
  return classesOf(rt.tree, "ai-idp-formerr").map((el) => textOf(el)).join(" | ");
}

// ---------------------------------------------------------------------------
// RPC fixture
// ---------------------------------------------------------------------------

interface IdentityItem {
  id: string;
  name: string;
  bio: string;
  summary: string;
  hue: number;
  source: string;
  definition: string;
  definitionVersion: number;
  definitionError: { code: string; message: string } | null;
}

function item(id: string, name: string, definition = "", version = 0, extra: Partial<IdentityItem> = {}): IdentityItem {
  return { id, name, bio: "", summary: "", hue: 210, source: "user", definition, definitionVersion: version, definitionError: null, ...extra };
}

function makeState(items: IdentityItem[], over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sessionId: "s1",
    selectable: true,
    selection: { source: "workspace", mode: "identity", identityId: "alpha", identityName: "远", anchorId: null, anchorStatus: null, lockSource: "workspace", locked: false, boundAt: null, selectedAt: null, error: null },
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
  // Fresh runtime per mount so hook slots never leak between tests.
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
  const chip = classesOf(rt.tree, "ai-idp-chip")[0];
  assert.ok(chip, "chip must be rendered");
  click(rt, chip, "chip");
  await settle(rt);
  assert.ok(popover(rt.tree), "popover must be open");
}

async function openCreate(rt: Runtime): Promise<AnyEl> {
  const entry = all(popover(rt.tree), (el) => el.type === "button" && el.props["role"] === "menuitem" && textOf(el).includes("新建身份"))[0];
  click(rt, entry ?? null, "new identity entry");
  await settle(rt);
  const pop = popover(rt.tree);
  assert.equal(pop?.props["data-view"], "create");
  return currentForm(rt);
}

async function openSettings(rt: Runtime): Promise<void> {
  const gear = classesOf(rt.tree, "ai-idp-gear")[0];
  assert.ok(gear, "settings gear must be rendered on the new-session hero");
  click(rt, gear, "settings gear");
  await settle(rt);
  assert.equal(popover(rt.tree)?.props["data-view"], "settings");
}

function menuItem(rt: Runtime, label: string): AnyEl | null {
  return all(popover(rt.tree), (el) => el.type === "button" && el.props["role"] === "menuitem" && textOf(el).includes(label))[0] ?? null;
}

async function openEdit(rt: Runtime, displayName: string): Promise<AnyEl> {
  await openSettings(rt);
  click(rt, menuItem(rt, "管理身份"), "manage identities entry");
  await settle(rt);
  assert.equal(popover(rt.tree)?.props["data-view"], "manageIdentities", "must switch to the manage-identities view");
  const row = menuItem(rt, displayName);
  assert.ok(row, `identity row for ${displayName} must exist`);
  click(rt, row, "identity row");
  await settle(rt);
  const after = popover(rt.tree);
  assert.equal(after?.props["data-view"], "edit", "must switch to the edit view");
  return currentForm(rt);
}
// ---------------------------------------------------------------------------
// D4b: proposals
// ---------------------------------------------------------------------------

function proposal(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, at: "2026-12-17T03:04:05.000Z", author: "agent:alpha", baseVersion: 2, text: "新定义文本", reason: "对话里用户要求更简洁", evidence: [], status: "open", decidedBy: null, decidedAt: null, note: null, appliedVersion: null, expired: false, ...over };
}

function detailOf(p: Record<string, unknown>, over: Record<string, unknown> = {}): Record<string, unknown> {
  const expired = p["expired"] === true;
  return { identityId: "alpha", currentVersion: expired ? 3 : 2, currentDefinition: "旧定义文本", proposal: p, canAccept: !expired, canReject: true, blockedReason: expired ? "定义已变化，请重新提议；此提议只能拒绝。" : null, ...over };
}

interface Fx { open: Record<string, unknown>[]; decided: string[]; decideResult?: unknown; }

function proposalRpc(fx: Fx) {
  return makeRpc((endpoint, payload) => {
    if (endpoint === "state") return { ok: true, value: makeState([item("alpha", "远", "旧定义文本", 2)]) };
    if (endpoint === "listDefinitionProposals") {
      return { ok: true, value: { identityId: "alpha", currentVersion: 2, openCount: fx.open.length, proposals: fx.open } };
    }
    if (endpoint === "getDefinitionProposal") {
      const p = fx.open.find((x) => x["id"] === payload["proposalId"]);
      if (!p) return { ok: false, error: { code: "DEFINITION_PROPOSAL_NOT_FOUND", message: "x", details: { field: "proposalId" } } };
      return { ok: true, value: detailOf(p) };
    }
    if (endpoint === "decideDefinitionProposal") {
      fx.decided.push(String(payload["action"]));
      if (fx.decideResult) return fx.decideResult;
      fx.open = fx.open.filter((x) => x["id"] !== payload["proposalId"]);
      return payload["action"] === "accept"
        ? { ok: true, value: { identityId: "alpha", action: "accept", proposal: {}, currentVersion: 3, currentDefinition: "新定义文本", reconciled: false, overSoftLimit: false, warning: null } }
        : { ok: true, value: { identityId: "alpha", action: "reject", proposal: {}, currentVersion: 2, currentDefinition: "旧定义文本", reconciled: false, overSoftLimit: false, warning: null } };
    }
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
}

async function openProposalList(rt: Runtime): Promise<void> {
  await openSettings(rt);
  click(rt, menuItem(rt, "候选整理"), "consolidate entry");
  await settle(rt);
  assert.equal(popover(rt.tree)?.props["data-view"], "consolidate");
  click(rt, menuItem(rt, "身份定义提议"), "definition proposals entry");
  await settle(rt);
  assert.equal(popover(rt.tree)?.props["data-view"], "proposals");
}

const byAction = (rt: Runtime, action: string): AnyEl | null => all(popover(rt.tree), (el) => el.props["data-action"] === action)[0] ?? null;

test("d4b client: the candidate-consolidation view surfaces the open-proposal count from listDefinitionProposals", async () => {
  const fx: Fx = { open: [proposal("p1"), proposal("p2")], decided: [] };
  const rpc = proposalRpc(fx);
  const rt = await mountPicker(rpc);
  await openSettings(rt);
  click(rt, menuItem(rt, "候选整理"), "consolidate entry");
  await settle(rt);
  assert.equal(popover(rt.tree)?.props["data-view"], "consolidate");
  assert.equal(rpc.calls.filter((c) => c.endpoint === "listDefinitionProposals").length, 1);
  assert.deepEqual(plain(rpc.calls.find((c) => c.endpoint === "listDefinitionProposals")!.payload), { sessionId: "s1", identityId: "alpha" });
  const defEntry = menuItem(rt, "身份定义提议");
  assert.ok(defEntry && textOf(defEntry).includes("待审 2 条"), textOf(defEntry ?? ({} as AnyEl)));
});

test("d4b client: a failing proposal list never blocks the editor", async () => {
  const rpc = makeRpc((endpoint) => {
    if (endpoint === "state") return { ok: true, value: makeState([item("alpha", "远", "旧", 2)]) };
    throw new Error("boom");
  });
  const rt = await mountPicker(rpc);
  await openEdit(rt, "远");
  await settle(rt);
  assert.equal(popover(rt.tree)?.props["data-view"], "edit");
  assert.equal(classesOf(popover(rt.tree), "ai-idp-formerr").length, 0);
});

test("d4b client: empty list shows 暂无待审提议", async () => {
  const fx: Fx = { open: [], decided: [] };
  const rt = await mountPicker(proposalRpc(fx));
  await openProposalList(rt);
  assert.ok(textOf(popover(rt.tree)).includes("暂无待审提议"));
});

test("d4b client: list rows show author, base version, reason and an expired tag", async () => {
  const fx: Fx = { open: [proposal("p1"), proposal("p2", { expired: true, baseVersion: 1, reason: null })], decided: [] };
  const rt = await mountPicker(proposalRpc(fx));
  await openProposalList(rt);
  const rows = classesOf(popover(rt.tree), "ai-idp-prop-row");
  assert.equal(rows.length, 2);
  assert.ok(textOf(rows[0]).includes("agent:alpha") && textOf(rows[0]).includes("基于 v2") && textOf(rows[0]).includes("对话里用户要求更简洁"));
  assert.ok(textOf(rows[1]).includes("已过期") && textOf(rows[1]).includes("未写理由"));
});

test("d4b client: detail shows current vs proposed text, reason, tri-state evidence labels, and opening it writes nothing", async () => {
  const ev = [
    { quote: "用户说要简洁", ref: "msg-1", source: "local-memory", at: null, verified: true },
    { quote: "对话里的原话", ref: "m3", source: "transcript", at: null, verified: true },
    { quote: "模型自述", ref: "", source: "mcp", at: null, verified: false },
  ];
  const fx: Fx = { open: [proposal("p1", { evidence: ev })], decided: [] };
  const rpc = proposalRpc(fx);
  const rt = await mountPicker(rpc);
  await openProposalList(rt);
  click(rt, classesOf(popover(rt.tree), "ai-idp-prop-row")[0] ?? null, "row");
  await settle(rt);
  const pop = popover(rt.tree)!;
  assert.equal(pop.props["data-view"], "proposalDetail");
  const panes = classesOf(pop, "ai-idp-prop-pane");
  assert.ok(textOf(panes[0]).includes("旧定义文本") && textOf(panes[0]).includes("当前定义 v2"));
  assert.ok(textOf(panes[1]).includes("新定义文本"));
  assert.ok(textOf(pop).includes("理由：对话里用户要求更简洁"));
  const evText = textOf(all(pop, (el) => el.props["data-section"] === "evidence")[0]);
  assert.ok(
    evText.includes("已核对·记忆库：用户说要简洁（msg-1）") &&
      evText.includes("已核对·会话原文：对话里的原话（m3）") &&
      evText.includes("未核实：模型自述"),
    evText
  );
  assert.ok(textOf(pop).includes("自称，未验证"));
  assert.equal(rpc.calls.filter((c) => c.endpoint === "decideDefinitionProposal").length, 0);
});

test("d4b client: accept needs a second confirm; cancelling the confirm writes nothing; confirming sends action+note and refreshes the editor", async () => {
  const fx: Fx = { open: [proposal("p1")], decided: [] };
  const rpc = proposalRpc(fx);
  const rt = await mountPicker(rpc);
  await openProposalList(rt);
  click(rt, classesOf(popover(rt.tree), "ai-idp-prop-row")[0] ?? null, "row");
  await settle(rt);
  setField(rt, field(popover(rt.tree), "proposal-note"), "  同意  ");
  click(rt, byAction(rt, "proposal-accept"), "accept");
  assert.equal(rpc.calls.filter((c) => c.endpoint === "decideDefinitionProposal").length, 0, "first click only arms the confirm");
  assert.ok(textOf(popover(rt.tree)).includes("确认接受？"));
  click(rt, byAction(rt, "proposal-confirm-cancel"), "cancel confirm");
  assert.equal(rpc.calls.filter((c) => c.endpoint === "decideDefinitionProposal").length, 0);
  assert.equal(classesOf(popover(rt.tree), "ai-idp-confirm").length, 0);
  click(rt, byAction(rt, "proposal-accept"), "accept");
  click(rt, byAction(rt, "proposal-confirm-yes"), "confirm");
  await settle(rt);
  await settle(rt);
  const calls = rpc.calls.filter((c) => c.endpoint === "decideDefinitionProposal");
  assert.equal(calls.length, 1);
  assert.deepEqual(plain(calls[0]!.payload), { sessionId: "s1", identityId: "alpha", proposalId: "p1", action: "accept", note: "同意" });
  const pop = popover(rt.tree)!;
  assert.equal(pop.props["data-view"], "proposals");
  assert.ok(textOf(pop).includes("已接受提议并应用到「远」（v3）"));
  assert.ok(textOf(pop).includes("暂无待审提议"));
});

test("d4b client: reject needs a confirm, omits an empty note, and leaves the definition untouched", async () => {
  const fx: Fx = { open: [proposal("p1")], decided: [] };
  const rpc = proposalRpc(fx);
  const rt = await mountPicker(rpc);
  await openProposalList(rt);
  click(rt, classesOf(popover(rt.tree), "ai-idp-prop-row")[0] ?? null, "row");
  await settle(rt);
  click(rt, byAction(rt, "proposal-reject"), "reject");
  assert.equal(rpc.calls.filter((c) => c.endpoint === "decideDefinitionProposal").length, 0);
  assert.ok(textOf(popover(rt.tree)).includes("确认拒绝？"));
  click(rt, byAction(rt, "proposal-confirm-yes"), "confirm reject");
  await settle(rt);
  await settle(rt);
  const calls = rpc.calls.filter((c) => c.endpoint === "decideDefinitionProposal");
  assert.deepEqual(plain(calls[0]!.payload), { sessionId: "s1", identityId: "alpha", proposalId: "p1", action: "reject" });
  assert.ok(textOf(popover(rt.tree)).includes("已拒绝该提议，身份定义未改动"));
});

test("d4b client: an expired proposal disables accept, explains why, and can still be rejected", async () => {
  const fx: Fx = { open: [proposal("p1", { expired: true })], decided: [] };
  const rt = await mountPicker(proposalRpc(fx));
  await openProposalList(rt);
  click(rt, classesOf(popover(rt.tree), "ai-idp-prop-row")[0] ?? null, "row");
  await settle(rt);
  const pop = popover(rt.tree)!;
  assert.equal(byAction(rt, "proposal-accept")!.props["disabled"], true);
  assert.equal(byAction(rt, "proposal-reject")!.props["disabled"], false);
  assert.ok(textOf(pop).includes("定义已变化，请重新提议"));
});

test("d4b client: a conflict on accept keeps the review open with a readable error and no list change", async () => {
  const fx: Fx = { open: [proposal("p1")], decided: [], decideResult: { ok: false, error: { code: "DEFINITION_VERSION_CONFLICT", message: "定义已变化", details: { field: "definition" } } } };
  const rt = await mountPicker(proposalRpc(fx));
  await openProposalList(rt);
  click(rt, classesOf(popover(rt.tree), "ai-idp-prop-row")[0] ?? null, "row");
  await settle(rt);
  click(rt, byAction(rt, "proposal-accept"), "accept");
  click(rt, byAction(rt, "proposal-confirm-yes"), "confirm");
  await settle(rt);
  await settle(rt);
  const pop = popover(rt.tree)!;
  assert.equal(pop.props["data-view"], "proposalDetail");
  assert.ok(textOf(classesOf(pop, "ai-idp-formerr")[0]).includes("定义已在别处改过"));
});

test("d4b client: Escape steps back detail → list → editor without writing", async () => {
  const fx: Fx = { open: [proposal("p1")], decided: [] };
  const rpc = proposalRpc(fx);
  const rt = await mountPicker(rpc);
  await openProposalList(rt);
  click(rt, classesOf(popover(rt.tree), "ai-idp-prop-row")[0] ?? null, "row");
  await settle(rt);
  const esc = () => { popover(rt.tree)!.props["onKeyDown"]({ key: "Escape", preventDefault() {}, stopPropagation() {} }); rt.render(); };
  esc();
  await settle(rt);
  assert.equal(popover(rt.tree)?.props["data-view"], "proposals");
  esc();
  await settle(rt);
  assert.equal(popover(rt.tree)?.props["data-view"], "consolidate");
  assert.equal(rpc.calls.filter((c) => c.endpoint === "decideDefinitionProposal").length, 0);
});

test("d4b client: accept confirmation and success notice surface the count of unverified evidence", async () => {
  const ev = [
    { quote: "用户说要简洁", ref: "msg-1", source: "session", at: null, verified: true },
    { quote: "模型自述", ref: "", source: "mcp", at: null, verified: false },
    { quote: "另一句自述", ref: "", source: "mcp", at: null, verified: false },
  ];
  const fx: Fx = { open: [proposal("p1", { evidence: ev })], decided: [] };
  const rpc = proposalRpc(fx);
  const rt = await mountPicker(rpc);
  await openProposalList(rt);
  click(rt, classesOf(popover(rt.tree), "ai-idp-prop-row")[0] ?? null, "row");
  await settle(rt);
  assert.equal(textOf(popover(rt.tree)).includes("未核实证据"), false, "detail counts only in the confirmation step");
  click(rt, byAction(rt, "proposal-accept"), "accept");
  const confirmText = textOf(classesOf(popover(rt.tree), "ai-idp-confirm")[0]);
  assert.ok(confirmText.includes("确认接受？") && confirmText.includes("未核实证据 2 条"), confirmText);
  click(rt, byAction(rt, "proposal-confirm-yes"), "confirm");
  await settle(rt);
  await settle(rt);
  const pop = popover(rt.tree)!;
  assert.equal(pop.props["data-view"], "proposals");
  assert.ok(textOf(pop).includes("已接受提议并应用到「远」（v3）") && textOf(pop).includes("未核实证据 2 条"), textOf(pop));
});

test("d4b client: a proposal with all evidence verified shows no unverified-evidence warning", async () => {
  const ev = [{ quote: "用户说要简洁", ref: "msg-1", source: "session", at: null, verified: true }];
  const fx: Fx = { open: [proposal("p1", { evidence: ev })], decided: [] };
  const rpc = proposalRpc(fx);
  const rt = await mountPicker(rpc);
  await openProposalList(rt);
  click(rt, classesOf(popover(rt.tree), "ai-idp-prop-row")[0] ?? null, "row");
  await settle(rt);
  click(rt, byAction(rt, "proposal-accept"), "accept");
  const confirmText = textOf(classesOf(popover(rt.tree), "ai-idp-confirm")[0]);
  assert.ok(confirmText.includes("确认接受？") && !confirmText.includes("未核实证据"), confirmText);
  click(rt, byAction(rt, "proposal-confirm-yes"), "confirm");
  await settle(rt);
  await settle(rt);
  const pop = popover(rt.tree)!;
  assert.ok(textOf(pop).includes("已接受提议并应用到「远」（v3）") && !textOf(pop).includes("未核实证据"), textOf(pop));
});

// ---------------------------------------------------------------------------
// v0.7.0 Phase B: 记忆 / 灵魂候选 review tab
// ---------------------------------------------------------------------------

function candidate(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    at: "2026-12-17T03:04:05.000Z",
    kind: "memory",
    author: "agent:alpha",
    text: "用户喜欢简洁的回答",
    reason: "对话里多次提到",
    evidence: [{ quote: "用户说别啰嗦", ref: "m3", source: "transcript", at: null, verified: true }],
    window: null,
    originSession: "s1",
    origin: "distill",
    status: "open",
    decidedBy: null,
    decidedAt: null,
    note: null,
    applied: null,
    ...over,
  };
}

interface CandFx {
  proposals?: Record<string, unknown>[];
  candidates: Record<string, unknown>[];
  providerAvailable?: boolean;
  decideResult?: unknown;
  decided?: Record<string, unknown>[];
}

function candidateRpc(fx: CandFx) {
  return makeRpc((endpoint, payload) => {
    if (endpoint === "state") return { ok: true, value: makeState([item("alpha", "远", "旧定义文本", 2)]) };
    if (endpoint === "listDefinitionProposals") {
      const open = fx.proposals ?? [];
      return { ok: true, value: { identityId: "alpha", currentVersion: 2, openCount: open.length, proposals: open } };
    }
    if (endpoint === "listCandidates") {
      return { ok: true, value: { identityId: "alpha", openCount: fx.candidates.length, candidates: fx.candidates, memoryProviderAvailable: fx.providerAvailable !== false } };
    }
    if (endpoint === "decideCandidate") {
      (fx.decided ??= []).push(plain(payload) as Record<string, unknown>);
      if (fx.decideResult) return fx.decideResult;
      const target = fx.candidates.find((c) => c["id"] === payload["candidateId"]);
      fx.candidates = fx.candidates.filter((c) => c["id"] !== payload["candidateId"]);
      return {
        ok: true,
        value: { action: payload["action"], candidate: { ...(target ?? {}), status: payload["action"] === "accept" ? "accepted" : "rejected" }, warning: null },
      };
    }
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
}

async function openCandidateList(rt: Runtime): Promise<void> {
  await openSettings(rt);
  click(rt, menuItem(rt, "候选整理"), "consolidate entry");
  await settle(rt);
  assert.equal(popover(rt.tree)?.props["data-view"], "consolidate");
  click(rt, menuItem(rt, "记忆候选"), "memory candidates entry");
  await settle(rt);
  assert.equal(popover(rt.tree)?.props["data-view"], "candidates");
}

test("v0.7.0 client: the candidate-consolidation view surfaces separate open-proposal and open-candidate counts", async () => {
  const fx: CandFx = { proposals: [proposal("p1"), proposal("p2")], candidates: [candidate("c1"), candidate("c2", { kind: "soul" }), candidate("c3")] };
  const rpc = candidateRpc(fx);
  const rt = await mountPicker(rpc);
  await openSettings(rt);
  click(rt, menuItem(rt, "候选整理"), "consolidate entry");
  await settle(rt);
  assert.equal(popover(rt.tree)?.props["data-view"], "consolidate");
  const defEntry = menuItem(rt, "身份定义提议");
  assert.ok(defEntry && textOf(defEntry).includes("待审 2 条"), textOf(defEntry ?? ({} as AnyEl)));
  const memEntry = menuItem(rt, "记忆候选");
  assert.ok(memEntry && textOf(memEntry).includes("待审 3 条"), textOf(memEntry ?? ({} as AnyEl)));
  assert.deepEqual(plain(rpc.calls.find((c) => c.endpoint === "listCandidates")!.payload), { sessionId: "s1" });
});

test("v0.7.0 client: candidates tab lists memory and soul candidates side by side", async () => {
  const fx: CandFx = {
    candidates: [
      candidate("c1"),
      candidate("c2", {
        kind: "soul",
        text: "说话直接",
        reason: null,
        evidence: [
          { quote: "别绕弯子", ref: "m7", source: "transcript", at: null, verified: true },
          { quote: "直接说", ref: "m9", source: "transcript", at: null, verified: true },
        ],
      }),
    ],
  };
  const rpc = candidateRpc(fx);
  const rt = await mountPicker(rpc);
  await openCandidateList(rt);
  const pop = popover(rt.tree)!;
  const activeTabs = all(pop, (el) => el.props["data-action"] === "candidates-tab" && el.props["aria-selected"] === "true");
  assert.equal(activeTabs.length, 1, "candidates tab must be marked active");
  assert.ok(all(pop, (el) => el.props["data-action"] === "proposals-tab").length === 1, "proposals tab must sit next to it");
  const rows = classesOf(pop, "ai-idp-cand-row");
  assert.equal(rows.length, 2, "memory and soul candidates are both listed as rows");
  const row0 = rows[0]!;
  assert.equal(classesOf(row0, "ai-idp-cand-kind")[0]!.props["data-kind"], "memory");
  assert.ok(textOf(row0).includes("记忆"));
  assert.ok(textOf(row0).includes("用户喜欢简洁的回答"));
  assert.ok(textOf(row0).includes("理由：对话里多次提到"));
  assert.ok(textOf(row0).includes("已核对·会话原文：用户说别啰嗦（m3）"), textOf(row0));
  const row1 = rows[1]!;
  assert.equal(classesOf(row1, "ai-idp-cand-kind")[0]!.props["data-kind"], "soul");
  assert.ok(textOf(row1).includes("灵魂"), "soul rows are labelled 灵魂");
  assert.ok(textOf(row1).includes("说话直接"), textOf(row1));
  assert.ok(!textOf(pop).includes("后续版本开放"), "no later-version note for soul");
  assert.equal(rpc.calls.filter((c) => c.endpoint === "decideCandidate").length, 0, "just opening the tab must not decide anything");
});

test("v0.7.0 client: candidate accept needs a second confirm, sends the exact payload, and refreshes the list", async () => {
  const fx: CandFx = { candidates: [candidate("c1")] };
  const rpc = candidateRpc(fx);
  const rt = await mountPicker(rpc);
  await openCandidateList(rt);
  click(rt, byAction(rt, "candidate-accept"), "candidate accept");
  assert.equal(rpc.calls.filter((c) => c.endpoint === "decideCandidate").length, 0, "first click only arms the confirm");
  assert.ok(textOf(popover(rt.tree)).includes("确认接受？"));
  click(rt, byAction(rt, "candidate-confirm-cancel"), "cancel confirm");
  assert.equal(rpc.calls.filter((c) => c.endpoint === "decideCandidate").length, 0);
  assert.equal(classesOf(popover(rt.tree), "ai-idp-confirm").length, 0);
  click(rt, byAction(rt, "candidate-accept"), "candidate accept");
  click(rt, byAction(rt, "candidate-confirm-yes"), "confirm");
  await settle(rt);
  await settle(rt);
  const calls = rpc.calls.filter((c) => c.endpoint === "decideCandidate");
  assert.equal(calls.length, 1);
  assert.deepEqual(plain(calls[0]!.payload), { sessionId: "s1", identityId: "alpha", candidateId: "c1", action: "accept" });
  const pop = popover(rt.tree)!;
  assert.equal(pop.props["data-view"], "candidates");
  assert.ok(textOf(pop).includes("已接受候选并写入「远」"));
  assert.ok(textOf(pop).includes("暂无待审候选"));
});

test("v0.7.0 client: accepting a soul candidate reports the new soul version", async () => {
  const fx: CandFx = {
    candidates: [candidate("c2", { kind: "soul", text: "更强的自我", applied: { soul_version: 5 } })],
  };
  const rpc = candidateRpc(fx);
  const rt = await mountPicker(rpc);
  await openCandidateList(rt);
  click(rt, byAction(rt, "candidate-accept"), "soul candidate accept");
  assert.ok(textOf(popover(rt.tree)).includes("确认接受？将把这条灵魂候选写入"), "soul confirm copy names the kind");
  click(rt, byAction(rt, "candidate-confirm-yes"), "confirm soul accept");
  await settle(rt);
  await settle(rt);
  const calls = rpc.calls.filter((c) => c.endpoint === "decideCandidate");
  assert.equal(calls.length, 1);
  assert.deepEqual(plain(calls[0]!.payload), { sessionId: "s1", identityId: "alpha", candidateId: "c2", action: "accept" });
  const pop = popover(rt.tree)!;
  assert.ok(textOf(pop).includes("已接受候选并写入「远」"), textOf(pop));
  assert.ok(textOf(pop).includes("灵魂版本更新为 v5"), textOf(pop));
});

test("v0.7.0 client: candidate reject needs a confirm and leaves the list refreshed", async () => {
  const fx: CandFx = { candidates: [candidate("c1")] };
  const rpc = candidateRpc(fx);
  const rt = await mountPicker(rpc);
  await openCandidateList(rt);
  click(rt, byAction(rt, "candidate-reject"), "candidate reject");
  assert.equal(rpc.calls.filter((c) => c.endpoint === "decideCandidate").length, 0);
  assert.ok(textOf(popover(rt.tree)).includes("确认拒绝？"));
  click(rt, byAction(rt, "candidate-confirm-yes"), "confirm reject");
  await settle(rt);
  await settle(rt);
  const calls = rpc.calls.filter((c) => c.endpoint === "decideCandidate");
  assert.equal(calls.length, 1);
  assert.deepEqual(plain(calls[0]!.payload), { sessionId: "s1", identityId: "alpha", candidateId: "c1", action: "reject" });
  assert.ok(textOf(popover(rt.tree)).includes("已拒绝该候选，未写入任何内容"));
});

test("v0.7.0 client: without a provider only the memory accept button is disabled; soul stays enabled", async () => {
  const soulEv = [
    { quote: "别绕弯子", ref: "m7", source: "transcript", at: null, verified: true },
    { quote: "直接说", ref: "m9", source: "transcript", at: null, verified: true },
  ];
  const fx: CandFx = {
    candidates: [candidate("c1"), candidate("c2", { kind: "soul", text: "更强的自我", evidence: soulEv })],
    providerAvailable: false,
  };
  const rt = await mountPicker(candidateRpc(fx));
  await openCandidateList(rt);
  const accepts = all(popover(rt.tree), (el) => el.props["data-action"] === "candidate-accept");
  assert.equal(accepts.length, 2, "memory and soul candidates are both listable");
  assert.equal(accepts[0]!.props["disabled"], true, "memory accept is disabled without a provider");
  assert.equal(textOf(accepts[0]), "未配置 provider");
  assert.equal(accepts[1]!.props["disabled"], false, "soul accept is not provider-blocked");
  assert.ok(!textOf(popover(rt.tree)).includes("后续版本开放"));
});

test("v0.7.0 client: candidates empty state, tab switch and Escape back to the editor", async () => {
  const fx: CandFx = { proposals: [proposal("p1")], candidates: [] };
  const rpc = candidateRpc(fx);
  const rt = await mountPicker(rpc);
  await openCandidateList(rt);
  const empty = classesOf(popover(rt.tree), "ai-idp-loading").find((el) => el.props["data-state"] === "candidates-empty");
  assert.ok(empty, "empty state must be shown");
  assert.equal(textOf(empty), "暂无待审候选");
  click(rt, byAction(rt, "proposals-tab"), "proposals tab");
  await settle(rt);
  assert.equal(popover(rt.tree)?.props["data-view"], "proposals");
  click(rt, byAction(rt, "candidates-tab"), "candidates tab");
  await settle(rt);
  assert.equal(popover(rt.tree)?.props["data-view"], "candidates");
  popover(rt.tree)!.props["onKeyDown"]({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  rt.render();
  await settle(rt);
  assert.equal(popover(rt.tree)?.props["data-view"], "consolidate");
  assert.equal(rpc.calls.filter((c) => c.endpoint === "decideCandidate").length, 0);
});

test("v0.7.0 client: a failed candidate decision keeps the tab open and shows the host's readable error", async () => {
  const fx: CandFx = {
    candidates: [candidate("c1")],
    decideResult: { ok: false, error: { code: "PROVIDER_ERROR", message: "provider 调用失败，未能写入记忆。", details: { field: "provider" } } },
  };
  const rpc = candidateRpc(fx);
  const rt = await mountPicker(rpc);
  await openCandidateList(rt);
  click(rt, byAction(rt, "candidate-accept"), "candidate accept");
  click(rt, byAction(rt, "candidate-confirm-yes"), "confirm");
  await settle(rt);
  await settle(rt);
  const pop = popover(rt.tree)!;
  assert.equal(pop.props["data-view"], "candidates");
  assert.ok(alertText(rt).includes("provider 调用失败，未能写入记忆。"), alertText(rt));
  assert.equal(classesOf(pop, "ai-idp-cand-row").length, 1, "the row is still there after the refresh");
});

test("v0.7.0 client: zh and en locale candidate keys match and mirror the client i18n table", () => {
  const zh = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../../dsh/locale/zh.json", import.meta.url)), "utf8"));
  const en = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../../dsh/locale/en.json", import.meta.url)), "utf8"));
  const keys = (o: Record<string, unknown>) => Object.keys(o).sort();
  assert.deepEqual(keys(zh), keys(en));
  assert.deepEqual(keys(zh["meta"] as Record<string, unknown>), keys(en["meta"] as Record<string, unknown>));
  assert.deepEqual(keys(zh["candidate"] as Record<string, unknown>), keys(en["candidate"] as Record<string, unknown>));
  const text = bundle.__test["candidateText"] as Record<string, unknown>;
  assert.deepEqual(zh["candidate"], plain(text));
  assert.deepEqual(keys(en["candidate"] as Record<string, unknown>), keys(text));
  for (const [k, v] of Object.entries(en["candidate"] as Record<string, unknown>)) assert.equal(typeof v, "string", k);
});
