import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// D1b Client behaviour tests: new-identity definition field + edit view.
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
// Create form: definition field
// ---------------------------------------------------------------------------

test("d1b client create: form exposes an optional multiline definition textarea and submits the text verbatim", async () => {
  const created: IdentityItem[] = [];
  const rpc = makeRpc((endpoint, payload) => {
    if (endpoint === "state") {
      if (created.length) {
        return { ok: true, value: makeState(created, { selection: { source: "pending", mode: "identity", identityId: "tide", identityName: "潮", lockSource: null } }) };
      }
      return { ok: true, value: makeState([item("alpha", "远", "旧定义", 2)]) };
    }
    if (endpoint === "createIdentity") {
      const definition = typeof payload["definition"] === "string" ? payload["definition"] : "";
      created.push(item(String(payload["slug"]), String(payload["name"]), definition, definition ? 1 : 0, { bio: String(payload["bio"] ?? "") }));
      return { ok: true, value: makeState(created, { selection: { source: "pending", mode: "identity", identityId: String(payload["slug"]), identityName: String(payload["name"]), lockSource: null } }) };
    }
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  const rt = await mountPicker(rpc);
  await openPicker(rt);
  const form = await openCreate(rt);
  const ta = field(form, "definition");
  assert.ok(ta, "definition textarea must be present");
  assert.equal(ta!.type, "textarea");
  assert.equal(ta!.props["rows"], 5);
  assert.equal(ta!.props["required"], undefined);
  assert.ok(String(ta!.props["placeholder"]).includes("留空"), "placeholder must say empty means no definition");
  assert.ok(textOf(form).includes("创建后写入定义与历史 v1"), "hint must explain the v1 history entry");

  const definition = "我是潮。\n\n先查证，再回答。\n  - 保留缩进\n\n";
  setField(rt, field(currentForm(rt), "name"), "潮");
  setField(rt, field(currentForm(rt), "slug"), "tide");
  setField(rt, field(currentForm(rt), "bio"), "实验记录。");
  setField(rt, field(currentForm(rt), "definition"), definition);
  assert.equal(field(currentForm(rt), "definition")?.props["value"], definition);
  submit(rt, currentForm(rt));
  await settle(rt);

  const createCall = rpc.calls.filter((c) => c.endpoint === "createIdentity").pop();
  assert.ok(createCall, "createIdentity must be called");
  assert.equal(createCall!.channel, "/wakefile");
  assert.deepEqual(plain(createCall!.payload), { sessionId: "s1", name: "潮", slug: "tide", bio: "实验记录。", definition });
  // Created → pending selection → popover closes and the live region announces it.
  assert.equal(popover(rt.tree), null, "popover closes after a successful create");
  const sr = classesOf(rt.tree, "ai-idp-sr")[0];
  assert.ok(sr && textOf(sr) === "已创建并选中身份：潮", `live region notice, got: ${sr ? textOf(sr) : "none"}`);
  // Re-opening the create form shows a reset form: definition is empty again.
  await openPicker(rt);
  const again = await openCreate(rt);
  assert.equal(field(again, "definition")?.props["value"], "");
  assert.equal(field(again, "name")?.props["value"], "");
});

test("d1b client create: empty or whitespace-only definition is omitted from the create payload", async () => {
  for (const value of ["", "  \n\t \n"]) {
    const rpc = makeRpc((endpoint, payload) => {
      if (endpoint === "state") return { ok: true, value: makeState([item("alpha", "远")]) };
      if (endpoint === "createIdentity") {
        return { ok: true, value: makeState([item("alpha", "远"), item(String(payload["slug"]), String(payload["name"]))]) };
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });
    const rt = await mountPicker(rpc);
    await openPicker(rt);
    await openCreate(rt);
    setField(rt, field(currentForm(rt), "name"), "无定义");
    setField(rt, field(currentForm(rt), "slug"), "t-none");
    setField(rt, field(currentForm(rt), "definition"), value);
    submit(rt, currentForm(rt));
    await settle(rt);
    const call = rpc.calls.filter((c) => c.endpoint === "createIdentity").pop();
    assert.ok(call, `createIdentity must be called for ${JSON.stringify(value)}`);
    assert.equal("definition" in call!.payload, false, `payload must omit whitespace-only/empty definition (${JSON.stringify(value)})`);
    assert.deepEqual(plain(call!.payload), { sessionId: "s1", name: "无定义", slug: "t-none" });
  }
});

test("d1b client create: a server-side definition error keeps the form open with the user's text intact", async () => {
  const rpc = makeRpc((endpoint) => {
    if (endpoint === "state") return { ok: true, value: makeState([item("alpha", "远")]) };
    if (endpoint === "createIdentity") {
      return { ok: false, error: { code: "DEFINITION_INVALID", message: "身份定义或历史记录无法读取或格式不合法。", details: { field: "definition" } } };
    }
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  const rt = await mountPicker(rpc);
  await openPicker(rt);
  await openCreate(rt);
  setField(rt, field(currentForm(rt), "name"), "坏");
  setField(rt, field(currentForm(rt), "slug"), "t-bad");
  setField(rt, field(currentForm(rt), "definition"), "我的定义草稿");
  submit(rt, currentForm(rt));
  await settle(rt);
  const pop = popover(rt.tree);
  assert.equal(pop?.props["data-view"], "create", "must stay in the create view on error");
  assert.equal(field(pop, "definition")?.props["value"], "我的定义草稿", "typed definition must survive the error");
  assert.equal(field(pop, "name")?.props["value"], "坏");
  assert.ok(alertText(rt).includes("格式不合法"), `form error must be readable: ${alertText(rt)}`);
  // A failed create must not trigger a select call or close the popover.
  assert.equal(rpc.calls.some((c) => c.endpoint === "select"), false);
});

// ---------------------------------------------------------------------------
// Edit view
// ---------------------------------------------------------------------------

test("d1b client edit: the settings → manage-identities list exposes an identity row that opens the editor without selecting, prefilled with current text and version", async () => {
  const rpc = makeRpc((endpoint) => {
    if (endpoint === "state") {
      return { ok: true, value: makeState([item("alpha", "远", "远的定义\n第二行\n", 3), item("beta", "青岚", "", 0)]) };
    }
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  const rt = await mountPicker(rpc);
  await openSettings(rt);
  click(rt, menuItem(rt, "管理身份"), "manage identities entry");
  await settle(rt);
  assert.equal(popover(rt.tree)?.props["data-view"], "manageIdentities");
  // No inline edit buttons remain on the picker list; identities are reached via the manage list.
  assert.equal(classesOf(popover(rt.tree), "ai-idp-edit").length, 0, "the picker list must not expose edit buttons");
  const alpha = menuItem(rt, "远");
  const beta = menuItem(rt, "青岚");
  assert.ok(alpha && beta, "both identities must be listed");
  click(rt, alpha, "identity row for 远");
  await settle(rt);
  const pop = popover(rt.tree);
  assert.equal(pop?.props["data-view"], "edit");
  // No selection or write was made by opening the editor.
  assert.equal(rpc.calls.some((c) => c.endpoint === "select"), false);
  assert.equal(rpc.calls.some((c) => c.endpoint === "setDefinition"), false);
  assert.ok(textOf(pop).includes("编辑身份定义"));
  assert.ok(textOf(pop).includes("远 · 当前 v3"), "header must show the current identity and version");
  const form = currentForm(rt);
  const ta = field(form, "definition")!;
  assert.equal(ta.type, "textarea");
  assert.equal(ta.props["value"], "远的定义\n第二行\n", "editor must be prefilled with the exact current definition");
  assert.ok(textOf(form).includes("保存会新增定义版本（作者：用户）"));
  assert.ok(textOf(pop).includes("只修改这个身份的定义，不改名字、简介或本次对话已做的选择。"));
  const save = buttonByText(pop, "保存定义");
  assert.ok(save);
  assert.equal(save!.props["disabled"], false);
  // Cancel returns to the manage-identities list without any RPC write.
  click(rt, buttonByText(pop, "取消"), "cancel");
  await settle(rt);
  assert.equal(popover(rt.tree)?.props["data-view"], "manageIdentities");
  assert.equal(rpc.calls.some((c) => c.endpoint === "setDefinition"), false);
  assert.equal(rpc.calls.some((c) => c.endpoint === "select"), false);
});

test("d1b client edit: saving sends the verbatim text with the form's expectVersion, returns to the list with a vN notice, and the cached state serves the new text/version on reopen", async () => {
  let server = { text: "第一版", version: 1 };
  const rpc = makeRpc((endpoint, payload) => {
    if (endpoint === "state") return { ok: true, value: makeState([item("alpha", "远", server.text, server.version)]) };
    if (endpoint === "setDefinition") {
      server = { text: String(payload["definition"]), version: Number(payload["expectVersion"]) + 1 };
      return { ok: true, value: { identityId: "alpha", definition: server.text, version: server.version, updatedAt: "2026-12-16T00:00:00.000Z", author: "user", overSoftLimit: false, warning: null } };
    }
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  const rt = await mountPicker(rpc);
  await openEdit(rt, "远");
  const stateCallsBefore = rpc.calls.filter((c) => c.endpoint === "state").length;

  const newText = "  第二版首行保留前导空格\n\n第二段带缩进：\n    - 条目\n";
  setField(rt, field(currentForm(rt), "definition"), newText);
  submit(rt, currentForm(rt));
  await settle(rt);

  const call = rpc.calls.filter((c) => c.endpoint === "setDefinition").pop();
  assert.ok(call, "setDefinition must be called");
  assert.equal(call!.channel, "/wakefile");
  assert.deepEqual(plain(call!.payload), { sessionId: "s1", identityId: "alpha", definition: newText, expectVersion: 1, reason: "client 编辑身份定义" });

  let pop = popover(rt.tree);
  assert.ok(pop, "popover stays open after save (returns to the list)");
  assert.equal(pop!.props["data-view"], "manageIdentities");
  const saved = classesOf(pop, "ai-idp-saved")[0];
  assert.ok(saved, "saved notice must be shown in the list");
  assert.equal(saved!.props["role"], "status");
  assert.equal(textOf(saved), "已保存「远」的身份定义（v2）");
  assert.equal(textOf(classesOf(rt.tree, "ai-idp-sr")[0]), "身份定义已保存");
  // Success must not refetch the whole state; the cache is updated in place.
  assert.equal(rpc.calls.filter((c) => c.endpoint === "state").length, stateCallsBefore);

  // Re-open: form reflects the saved text and the advanced version.
  const form = await openEdit(rt, "远");
  assert.ok(textOf(popover(rt.tree)).includes("远 · 当前 v2"), "re-opened editor must show the new version");
  assert.equal(field(form, "definition")?.props["value"], newText, "re-opened editor must show the saved text");
  // A second save therefore carries expectVersion 2.
  setField(rt, field(currentForm(rt), "definition"), "第三版");
  submit(rt, currentForm(rt));
  await settle(rt);
  const second = rpc.calls.filter((c) => c.endpoint === "setDefinition").pop();
  assert.equal(second!.payload["expectVersion"], 2);
  assert.equal(second!.payload["definition"], "第三版");
  assert.equal(textOf(classesOf(popover(rt.tree), "ai-idp-saved")[0]), "已保存「远」的身份定义（v3）");
});

test("d1b client edit: a soft-limit warning from the server is appended to the saved notice", async () => {
  const longText = "定".repeat(801);
  const rpc = makeRpc((endpoint, payload) => {
    if (endpoint === "state") return { ok: true, value: makeState([item("alpha", "远", "旧", 1)]) };
    if (endpoint === "setDefinition") {
      return { ok: true, value: { identityId: "alpha", definition: String(payload["definition"]), version: 2, updatedAt: "2026-12-16T00:00:00.000Z", author: "user", overSoftLimit: true, warning: "定义较长，建议精简（软上限 800 字）。" } };
    }
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  const rt = await mountPicker(rpc);
  await openEdit(rt, "远");
  setField(rt, field(currentForm(rt), "definition"), longText);
  submit(rt, currentForm(rt));
  await settle(rt);
  const saved = classesOf(popover(rt.tree), "ai-idp-saved")[0];
  assert.ok(saved);
  assert.equal(textOf(saved), "已保存「远」的身份定义（v2）。定义较长，建议精简（软上限 800 字）。");
});

test("d1b client edit: clearing the definition sends an empty string and refreshes the cache", async () => {
  let server = { text: "将被清除", version: 1 };
  const rpc = makeRpc((endpoint, payload) => {
    if (endpoint === "state") return { ok: true, value: makeState([item("alpha", "远", server.text, server.version)]) };
    if (endpoint === "setDefinition") {
      server = { text: String(payload["definition"]), version: 2 };
      return { ok: true, value: { identityId: "alpha", definition: server.text, version: server.version, updatedAt: "2026-12-16T00:00:00.000Z", author: "user", overSoftLimit: false, warning: null } };
    }
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  const rt = await mountPicker(rpc);
  await openEdit(rt, "远");
  setField(rt, field(currentForm(rt), "definition"), "");
  submit(rt, currentForm(rt));
  await settle(rt);
  const call = rpc.calls.filter((c) => c.endpoint === "setDefinition").pop();
  assert.ok(call);
  assert.equal(call!.payload["definition"], "");
  assert.equal(call!.payload["expectVersion"], 1);
  assert.equal(textOf(classesOf(popover(rt.tree), "ai-idp-saved")[0]), "已保存「远」的身份定义（v2）");
  const form = await openEdit(rt, "远");
  assert.equal(field(form, "definition")?.props["value"], "");
});

test("d1b client edit: a version conflict keeps the user's unsaved text in the form, explains it, silently refetches, and reopening starts from the server's newer version", async () => {
  let server = { text: "v2 文本", version: 2 };
  let stateCalls = 0;
  const rpc = makeRpc((endpoint) => {
    if (endpoint === "state") {
      stateCalls++;
      return { ok: true, value: makeState([item("alpha", "远", server.text, server.version)]) };
    }
    if (endpoint === "setDefinition") {
      // Somebody else saved v3 in the meantime.
      server = { text: "别处保存的 v3", version: 3 };
      return { ok: false, error: { code: "DEFINITION_VERSION_CONFLICT", message: "身份定义已被更新（当前版本 3，提交时携带 2）。", details: { field: "definition" } } };
    }
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  const rt = await mountPicker(rpc);
  await openEdit(rt, "远");
  const draft = "我的未保存草稿\n不能被别处版本覆盖";
  setField(rt, field(currentForm(rt), "definition"), draft);
  const statesBeforeSubmit = stateCalls;
  submit(rt, currentForm(rt));
  await settle(rt);
  await settle(rt);

  const pop = popover(rt.tree);
  assert.equal(pop?.props["data-view"], "edit", "conflict must keep the edit view open");
  assert.equal(field(pop, "definition")?.props["value"], draft, "the user's draft must remain in the textarea");
  const alert = classesOf(pop, "ai-idp-alert")[0];
  assert.ok(alert, "a conflict alert must be rendered");
  assert.ok(textOf(alert).includes("定义已被别处修改"), `alert title must name the conflict: ${textOf(alert)}`);
  assert.ok(textOf(alert).includes("定义已在别处改过，请关闭后重开当前表单"), `alert detail must say how to recover: ${textOf(alert)}`);
  assert.ok(stateCalls > statesBeforeSubmit, "conflict must trigger a silent state refetch");
  assert.ok(textOf(popover(rt.tree)).includes("远 · 当前 v2"), "the open form keeps its original base version until reopened");

  // Cancel → reopen: now the editor starts from the server's v3 text (the cache was refreshed).
  click(rt, buttonByText(popover(rt.tree), "取消"), "cancel");
  await settle(rt);
  assert.equal(popover(rt.tree)?.props["data-view"], "manageIdentities");
  const form = await openEdit(rt, "远");
  assert.ok(textOf(popover(rt.tree)).includes("远 · 当前 v3"), "reopened editor must show v3");
  assert.equal(field(form, "definition")?.props["value"], "别处保存的 v3", "reopened editor must start from the newer server text");
  assert.equal(classesOf(popover(rt.tree), "ai-idp-alert").length, 0, "reopened form clears the old conflict alert");
});

test("d1b client edit: an identity whose definition history is unreadable shows the error, disables saving, and never calls setDefinition", async () => {
  const broken = item("alpha", "远", "", 0, { definitionError: { code: "DEFINITION_INVALID", message: "身份定义或历史记录无法读取，请在文件层面检查后再保存。" } });
  const rpc = makeRpc((endpoint) => {
    if (endpoint === "state") return { ok: true, value: makeState([broken, item("beta", "青岚", "正常", 1)]) };
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  const rt = await mountPicker(rpc);
  await openEdit(rt, "远");
  const pop = popover(rt.tree)!;
  const form = currentForm(rt);
  const save = buttonByText(pop, "保存定义")!;
  assert.ok(save);
  assert.equal(save.props["disabled"], true, "saving must be disabled while the record is unreadable");
  const err = classesOf(pop, "ai-idp-formerr")[0];
  assert.ok(err, "the unreadable-record reason must be shown");
  assert.ok(textOf(err).includes("请在文件层面检查后再保存"), `reason text: ${textOf(err)}`);
  assert.ok(textOf(err).includes("保存前请先修复记录"), "must tell the user to fix the record before saving");
  // Even a forced submit (e.g. Enter inside the textarea) must be refused client-side.
  form.props["onSubmit"]({ preventDefault() {}, stopPropagation() {} });
  runtime.render();
  await settle(runtime);
  assert.equal(rpc.calls.some((c) => c.endpoint === "setDefinition"), false, "no write may be attempted for an unreadable record");
  // The healthy sibling identity still edits normally.
  click(rt, buttonByText(popover(rt.tree), "取消"), "cancel");
  await settle(rt);
  await openEdit(rt, "青岚");
  assert.equal(buttonByText(popover(rt.tree), "保存定义")?.props["disabled"], false);
});

test("d1b client edit: submit is single-flight while saving and ignores repeated submits", async () => {
  let resolveWrite: ((v: unknown) => void) | null = null;
  const rpc = makeRpc((endpoint) => {
    if (endpoint === "state") return { ok: true, value: makeState([item("alpha", "远", "旧", 1)]) };
    if (endpoint === "setDefinition") {
      return new Promise((resolve) => { resolveWrite = resolve; });
    }
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  const rt = await mountPicker(rpc);
  await openEdit(rt, "远");
  setField(rt, field(currentForm(rt), "definition"), "新文本");
  submit(rt, currentForm(rt));
  // While the write is in flight: busy indicator, disabled textarea/save, second submit ignored.
  let pop = popover(rt.tree)!;
  assert.equal(field(pop, "definition")?.props["disabled"], true, "textarea disabled while saving");
  assert.equal(buttonByText(pop, "保存中…")?.props["disabled"], true, "save button shows progress and is disabled");
  assert.ok(textOf(pop).includes("保存中…"));
  currentForm(rt).props["onSubmit"]({ preventDefault() {}, stopPropagation() {} });
  rt.render();
  await settle(rt);
  assert.equal(rpc.calls.filter((c) => c.endpoint === "setDefinition").length, 1, "only one setDefinition call may be in flight");
  // Finish the write → back to the list with the notice.
  resolveWrite!({ ok: true, value: { identityId: "alpha", definition: "新文本", version: 2, updatedAt: "2026-12-16T00:00:00.000Z", author: "user", overSoftLimit: false, warning: null } });
  await settle(rt);
  pop = popover(rt.tree)!;
  assert.equal(pop.props["data-view"], "manageIdentities");
  assert.equal(textOf(classesOf(pop, "ai-idp-saved")[0]), "已保存「远」的身份定义（v2）");
  assert.equal(rpc.calls.filter((c) => c.endpoint === "setDefinition").length, 1);
});

test("d1b client edit: a non-conflict save error (e.g. identity deleted) keeps the draft and shows the alert", async () => {
  const rpc = makeRpc((endpoint) => {
    if (endpoint === "state") return { ok: true, value: makeState([item("alpha", "远", "旧", 1)]) };
    if (endpoint === "setDefinition") {
      return { ok: false, error: { code: "IDENTITY_MISSING", message: "该身份不存在或已被删除。", details: { field: "definition" } } };
    }
    throw new Error(`unexpected endpoint ${endpoint}`);
  });
  const rt = await mountPicker(rpc);
  await openEdit(rt, "远");
  setField(rt, field(currentForm(rt), "definition"), "草稿仍在");
  const stateCount = rpc.calls.filter((c) => c.endpoint === "state").length;
  submit(rt, currentForm(rt));
  await settle(rt);
  await settle(rt);
  const pop = popover(rt.tree)!;
  assert.equal(pop.props["data-view"], "edit", "must stay in edit view");
  assert.equal(field(pop, "definition")?.props["value"], "草稿仍在", "draft is preserved");
  assert.ok(textOf(classesOf(pop, "ai-idp-alert")[0]).includes("这个身份已不存在"), `alert: ${textOf(classesOf(pop, "ai-idp-alert")[0])}`);
  assert.equal(rpc.calls.filter((c) => c.endpoint === "state").length, stateCount, "non-conflict errors must not trigger a refetch");
  assert.equal(buttonByText(pop, "保存定义")?.props["disabled"], false, "the user may retry");
});
