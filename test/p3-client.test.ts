import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { RPC_CHANNEL, RPC_ENDPOINTS } from "../src/dsh/identity-rpc.js";

// ---------------------------------------------------------------------------
// Loader harness: runs the shipped client bundle in a VM with a fake module
// loader and a minimal React stub, exactly like the DSH Web client would.
// ---------------------------------------------------------------------------

const CLIENT_PATH = fileURLToPath(new URL("../../client/client.js", import.meta.url));
const SOURCE = fs.readFileSync(CLIENT_PATH, "utf8");

interface HookRuntime {
  React: Record<string, unknown>;
  reset(): void;
  runEffects(): void;
}

/** Tiny hook runtime so the component body can be called once (no effects). */
function makeReactStub(): HookRuntime {
  let states: unknown[] = [];
  let refs: { current: unknown }[] = [];
  let effects: (() => unknown)[] = [];
  let stateIdx = 0;
  let refIdx = 0;
  const Fragment = Symbol("Fragment");
  const React: Record<string, unknown> = {
    Fragment,
    createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) };
    },
    useState(init: unknown) {
      const i = stateIdx++;
      if (!(i in states)) states[i] = typeof init === "function" ? (init as () => unknown)() : init;
      const set = (v: unknown) => {
        states[i] = typeof v === "function" ? (v as (prev: unknown) => unknown)(states[i]) : v;
      };
      return [states[i], set];
    },
    useRef(init: unknown) {
      const i = refIdx++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    },
    useCallback(fn: unknown) {
      return fn;
    },
    useEffect(fn: unknown) {
      effects.push(fn as () => unknown);
    },
  };
  return {
    React,
    reset() {
      states = [];
      refs = [];
      stateIdx = 0;
      refIdx = 0;
      effects = [];
    },
    runEffects() {
      const pending = effects;
      effects = [];
      for (const fn of pending) fn();
      // A real React render after an effect starts hook indices from zero.
      stateIdx = 0;
      refIdx = 0;
    },
  };
}

interface TestHooks {
  deriveChip(state: unknown): {
    tone: string;
    value: string;
    note: string | null;
    error: { code?: string; message?: string; field?: string } | null;
    locked: boolean;
    sending: boolean;
  };
  errorTitle(err: unknown): string;
  errorDetail(err: unknown): string;
  formatTime(iso: string): string;
  firstChar(name: unknown): string;
  computePos(rect: { left: number; right: number; top: number; bottom: number }, popHeight: number, vw?: number, vh?: number): { left: number; top: number; width: number };
  workspaceBadge(state: unknown): string;
  defaultDescription(state: unknown): string;
  currentChecked(state: unknown): { kind: string; id: string | null; anchorId: string | null };
  slot: string;
  slotId: string;
  headerSlot: string;
  headerId: string;
  settingsSlot: string;
  settingsId: string;
  rpcChannel: string;
  styleId: string;
}

interface LoadedBundle {
  module: {
    inject: string[];
    apply(ctx: unknown): void;
    __test: TestHooks;
  };
  hooks: HookRuntime;
}

const loaded: LoadedBundle[] = [];

function loadBundle(options: { localStorage?: unknown } = {}): LoadedBundle {
  const hooks = makeReactStub();
  let captured: { id?: string; factory?: (req: (id: string) => unknown) => unknown } | null = null;
  const sandbox = {
    console,
    window: {
      localStorage: options.localStorage,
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
  assert.equal(spec.id, "wakefile-core");
  assert.equal(typeof spec.factory, "function");
  const module = spec.factory!((id: string) => {
    if (id === "react") return hooks.React;
    throw new Error(`not found: ${id}`);
  }) as LoadedBundle["module"];
  const bundle = { module, hooks };
  loaded.push(bundle);
  return bundle;
}

const bundle = loadBundle();
const T = bundle.module.__test;
/** VM-realm objects carry foreign prototypes; compare them as plain JSON. */
const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

// ---------------------------------------------------------------------------
// Module surface
// ---------------------------------------------------------------------------

test("client bundle exposes inject list and apply without DSH internals", () => {
  const reqs = Array.from(SOURCE.matchAll(/require\(['"]([^'"]+)['"]\)/g)).map((m) => m[1]);
  const allowed = new Set(["react", "react-dom"]);
  for (const r of reqs) assert.ok(allowed.has(r as string), `unexpected require(${r})`);
  assert.deepEqual(plain(bundle.module.inject), ["slots", "connection"]);
  assert.equal(typeof bundle.module.apply, "function");
});

test("client bundle is a no-op when the DSH module loader is absent", () => {
  assert.doesNotThrow(() => vm.runInNewContext(SOURCE, { console }, { filename: "client/client.js" }));
});

test("apply() registers the picker on conversation.hero.options", () => {
  const calls: unknown[][] = [];
  const rpc = { call: async () => ({ ok: true, value: {} }) };
  const ctx = {
    connection: { rpc },
    slots: {
      inject(slot: string, cb: () => unknown) {
        calls.push(["inject", slot]);
        return cb();
      },
      register(def: unknown, comp: unknown) {
        calls.push(["register", def, comp]);
        return () => {};
      },
    },
  };
  assert.doesNotThrow(() => bundle.module.apply(ctx));
  assert.equal(calls.length, 6);
  assert.equal(calls[0]![0], "inject");
  assert.equal(calls[0]![1], "conversation.hero.options");
  assert.equal(calls[0]![1], T.slot);
  const def = calls[1]![1] as { name: string; id: string; order: number; label: string; inject: (sessionId: string) => unknown };
  assert.equal(calls[1]![0], "register");
  assert.equal(def.name, "conversation.hero.options");
  assert.equal(def.id, T.slotId);
  assert.equal(def.id, "wakefile.picker");
  assert.equal(def.order, 100);
  assert.equal(def.label, "身份");
  assert.deepEqual(plain(def.inject("session-1")), { sessionId: "session-1", rpc: {} });
  assert.equal((def.inject("session-1") as { rpc: unknown }).rpc, rpc);
  assert.equal(typeof calls[1]![2], "function");
  assert.equal(calls[2]![0], "inject");
  assert.equal(calls[2]![1], "conversation.session.header.utilities");
  const headerDef = calls[3]![1] as { name: string; id: string; inject: (sessionId: string) => unknown };
  assert.equal(calls[3]![0], "register");
  assert.equal(headerDef.name, "conversation.session.header.utilities");
  assert.equal(headerDef.id, T.headerId);
  assert.deepEqual(plain(headerDef.inject("session-1")), { sessionId: "session-1", rpc: {} });

  assert.equal(calls[4]![0], "inject");
  assert.equal(calls[4]![1], "settings.section");
  assert.equal(calls[4]![1], T.settingsSlot);
  const settingsDef = calls[5]![1] as { name: string; id: string; order: number; label: string };
  assert.equal(calls[5]![0], "register");
  assert.equal(settingsDef.name, "settings.section");
  assert.equal(settingsDef.id, T.settingsId);
  assert.equal(settingsDef.id, "wakefile-settings");
  assert.equal(settingsDef.order, 101);
  assert.equal(settingsDef.label, "Wakefile 设置");
  assert.equal(typeof calls[5]![2], "function");
});

test("apply() degrades gracefully without the slots service", () => {
  assert.doesNotThrow(() => bundle.module.apply({}));
  assert.doesNotThrow(() => bundle.module.apply({ slots: {} }));
});

test("client RPC channel and endpoints match the Host contract", () => {
  assert.equal(T.rpcChannel, RPC_CHANNEL);
  for (const endpoint of RPC_ENDPOINTS) {
    assert.ok(SOURCE.includes(`rpcCall(rpc, '${endpoint}'`), `client must call Host endpoint ${endpoint}`);
  }
  // Every call passes sessionId only plus explicit ids; never a workspace path.
  assert.ok(!/workspacePath|workingDirectory|cwd/.test(SOURCE.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "")));
  assert.equal(T.styleId, "wakefile-picker-style");
});

test("package manifest declares the web client module and ships it", () => {
  const pkg = JSON.parse(
    fs.readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8")
  ) as {
    version: string;
    exports: Record<string, string>;
    files: string[];
    dsh: {
      client?: { platform?: string; immediately?: boolean; inject?: string[] };
      bundle?: { patch?: string };
    };
  };
  assert.equal(pkg.version, "1.4.0");
  assert.equal(pkg.exports["./client"], "./client/client.js");
  assert.ok(fs.existsSync(fileURLToPath(new URL("../../client/client.js", import.meta.url))));
  assert.ok(pkg.files.includes("client"), "client/ must be in the npm files whitelist");
  assert.equal(pkg.dsh.client?.platform, "web");
  assert.equal(pkg.dsh.client?.immediately, true);
  assert.deepEqual(pkg.dsh.client?.inject, [
    "@deepseek-ai/dsh-client-ui-conversation",
    "@deepseek-ai/dsh-client-connection",
  ]);
  assert.equal(pkg.dsh.bundle?.patch, "./dsh/cordis.patch.yml");
});

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test("firstChar: first grapheme of a name, '?' for empty or null", () => {
  assert.equal(T.firstChar("远"), "远");
  assert.equal(T.firstChar("nova"), "N");
  assert.equal(T.firstChar("  nova  "), "N");
  assert.equal(T.firstChar(""), "?");
  assert.equal(T.firstChar("   "), "?");
  assert.equal(T.firstChar(null), "?");
  assert.equal(T.firstChar(undefined), "?");
});

test("formatTime: MM-DD HH:mm in local time, empty for invalid input", () => {
  assert.equal(T.formatTime(""), "");
  assert.equal(T.formatTime("not-a-date"), "");
  assert.equal(T.formatTime(null as unknown as string), "");
  const iso = new Date(2026, 11, 16, 9, 5).toISOString();
  assert.equal(T.formatTime(iso), "12-16 09:05");
});

test("computePos: below by default, flipped above near the bottom, clamped horizontally", () => {
  const rect = { left: 200, right: 280, top: 400, bottom: 428 };
  assert.deepEqual(plain(T.computePos(rect, 300, 1280, 800)), { left: 200, top: 436, width: 380 });
  // bottom+8=436, +300 > 788 -> flip above: 400-8-300=92 >= 12
  assert.deepEqual(plain(T.computePos({ left: 200, right: 280, top: 500, bottom: 528 }, 300, 1280, 800)), { left: 200, top: 192, width: 380 });
  // too tall to fit above either -> clamp to viewport bottom gutter
  assert.deepEqual(plain(T.computePos({ left: 200, right: 280, top: 500, bottom: 528 }, 700, 1280, 800)), { left: 200, top: 88, width: 380 });
  // left gutter
  assert.equal(T.computePos({ left: 2, right: 60, top: 100, bottom: 128 }, 200, 1280, 800).left, 12);
  // right gutter
  assert.equal(T.computePos({ left: 1100, right: 1180, top: 100, bottom: 128 }, 200, 1280, 800).left, 1280 - 380 - 12);
  // narrow viewport
  const narrow = T.computePos({ left: 10, right: 90, top: 10, bottom: 38 }, 200, 320, 640);
  assert.equal(narrow.width, 320 - 24);
  assert.equal(narrow.left, 12);
});

test("error copy: known codes get specific titles and guidance; unknown falls back", () => {
  assert.equal(T.errorTitle({ code: "IDENTITY_NOT_FOUND" }), "这个身份已被删除");
  assert.match(T.errorDetail({ code: "IDENTITY_NOT_FOUND" }), /改选其他身份/);
  assert.equal(T.errorTitle({ code: "STATE_IO_ERROR" }), "读取失败");
  assert.match(T.errorDetail({ code: "STATE_IO_ERROR" }), /稍后重试/);
  assert.equal(T.errorTitle({ code: "SESSION_IDENTITY_LOCKED" }), "身份选择已锁定");
  assert.match(T.errorDetail({ code: "SESSION_IDENTITY_LOCKED" }), /首条消息.*锁定/);
  assert.equal(T.errorTitle({ code: "ANCHOR_IDENTITY_MISSING" }), "原对话的身份已删除");
  assert.equal(T.errorTitle({ code: "PENDING_INVALID" }), "选择记录损坏");
  assert.match(T.errorDetail({ code: "INVALID_ARGS", message: "slug bad" }), /slug bad/);
  assert.equal(T.errorTitle({ code: "WHATEVER" }), "身份不可用");
  assert.equal(T.errorDetail(null), "请改选其他身份，或这次先不启用。");
  assert.equal(T.errorDetail({ code: "WHATEVER", message: "boom" }), "boom");
});

// ---------------------------------------------------------------------------
// deriveChip — mirrors Host state, never invents validity
// ---------------------------------------------------------------------------

function state(over: Record<string, unknown> = {}): Record<string, unknown> {
  const selection = {
    source: "workspace",
    mode: "identity",
    identityId: "alpha",
    identityName: "远",
    anchorId: null,
    anchorStatus: null,
    lockSource: "workspace",
    locked: false,
    boundAt: null,
    selectedAt: null,
    error: null,
    ...((over["selection"] as object) ?? {}),
  };
  const workspace = {
    mapped: true,
    slug: "alpha",
    identityId: "alpha",
    identityName: "远",
    valid: true,
    error: null,
    ...((over["workspace"] as object) ?? {}),
  };
  return { sessionId: "s1", selectable: true, selection, workspace, overridesWorkspace: false, emphasized: false, identities: { items: [], invalid: [] }, anchors: [], ...over };
}

test("deriveChip: workspace default is shown as the normal value", () => {
  const c = T.deriveChip(state());
  assert.equal(c.tone, "normal");
  assert.equal(c.value, "远");
  assert.equal(c.note, null);
  assert.equal(c.error, null);
  assert.equal(c.locked, false);
});

test("deriveChip: unmapped workspace without pending reads 未绑定 and never fakes a default", () => {
  const c = T.deriveChip(state({ workspace: { mapped: false, slug: null, identityId: null, identityName: null, valid: false, error: null } }));
  assert.equal(c.value, "未绑定，选择身份");
  assert.equal(c.tone, "normal");
  assert.equal(c.error, null);
});

test("deriveChip: pending identity is an override and notes the workspace default when different", () => {
  const c = T.deriveChip(
    state({
      overridesWorkspace: true,
      selection: { source: "pending", mode: "identity", identityId: "beta", identityName: "青岚", lockSource: null },
    })
  );
  assert.equal(c.tone, "override");
  assert.equal(c.value, "青岚");
  assert.match(String(c.note), /默认：远/);
});

test("deriveChip: pending identity matching the workspace default shows no override note", () => {
  const c = T.deriveChip(
    state({ overridesWorkspace: false, selection: { source: "pending", mode: "identity", identityId: "alpha", identityName: "远", lockSource: null } })
  );
  assert.equal(c.tone, "override");
  assert.equal(c.value, "远");
  assert.equal(c.note, null);
});

test("deriveChip: pending none is muted and annotated", () => {
  const c = T.deriveChip(state({ selection: { source: "pending", mode: "none", identityId: null, identityName: null, lockSource: null } }));
  assert.equal(c.tone, "muted");
  assert.equal(c.value, "不启用");
  assert.match(String(c.note), /不注入人格/);
});

test("deriveChip: workspace failure outranks a healthy-looking default", () => {
  const err = { code: "IDENTITY_NOT_FOUND", message: "gone", field: "workspace", retryable: false };
  const c = T.deriveChip(
    state({
      selection: { source: "invalid", identityId: null, identityName: null, error: { ...err, field: "workspace" } },
      workspace: { mapped: true, slug: "ghost", identityId: "ghost", identityName: null, valid: false, error: err },
    })
  );
  assert.equal(c.tone, "error");
  assert.equal(c.value, "默认身份失效");
  assert.equal(c.error!.field, "workspace");
  assert.equal(c.error!.code, "IDENTITY_NOT_FOUND");
});

test("deriveChip: broken identity selection keeps its name and marks 不可用", () => {
  const c = T.deriveChip(
    state({
      selection: {
        source: "invalid",
        mode: "identity",
        identityId: "nova",
        identityName: "诺娃",
        error: { code: "IDENTITY_INVALID", message: "bad", field: "identity", retryable: false },
      },
    })
  );
  assert.equal(c.tone, "error");
  assert.equal(c.value, "诺娃 · 不可用");
  assert.equal(c.error!.field, "identity");
});

test("deriveChip: PENDING_INVALID without a recoverable name still shows a readable error", () => {
  const c = T.deriveChip(
    state({
      selection: {
        source: "invalid",
        mode: null,
        identityId: null,
        identityName: null,
        error: { code: "PENDING_INVALID", message: "corrupt", field: "pending", retryable: false },
      },
    })
  );
  assert.equal(c.tone, "error");
  assert.equal(c.value, "选择记录损坏");
});

test("deriveChip: anchor failure shows 锚点不可用 and the note", () => {
  const c = T.deriveChip(
    state({
      selection: {
        source: "invalid",
        mode: "identity",
        identityId: "alpha",
        identityName: "远",
        anchorId: "old",
        error: { code: "ANCHOR_IDENTITY_MISSING", message: "old identity gone", field: "anchor", retryable: false },
      },
    })
  );
  assert.equal(c.tone, "error");
  assert.equal(c.value, "锚点不可用");
  assert.match(String(c.note), /身份已删除/);
});

test("deriveChip: locked sessions are muted with 已锁定; locked none shows 不启用", () => {
  const lockedIdentity = T.deriveChip(
    state({ selection: { source: "locked", mode: "identity", identityId: "alpha", identityName: "远", locked: true } })
  );
  assert.equal(lockedIdentity.tone, "muted");
  assert.equal(lockedIdentity.value, "远");
  assert.equal(lockedIdentity.note, "已锁定");
  assert.equal(lockedIdentity.locked, true);

  const lockedNone = T.deriveChip(state({ selection: { source: "locked", mode: "none", identityId: null, identityName: null, locked: true } }));
  assert.equal(lockedNone.value, "不启用");
  assert.equal(lockedNone.locked, true);
});

test("deriveChip: a state copied from the Host keeps an explicit error even on pending source", () => {
  const c = T.deriveChip(
    state({
      selection: {
        source: "pending",
        mode: "identity",
        identityId: "alpha",
        identityName: "远",
        error: { code: "STATE_IO_ERROR", message: "io", field: "request", retryable: true },
      },
    })
  );
  assert.equal(c.tone, "error");
  assert.equal(c.error!.code, "STATE_IO_ERROR");
});

test("workspaceBadge and defaultDescription reflect the Host workspace block", () => {
  assert.equal(T.workspaceBadge(state()), "alpha");
  assert.equal(T.workspaceBadge(state({ workspace: { mapped: false, slug: null, identityId: null, identityName: null, valid: false, error: null } })), "未绑定");
  assert.match(T.defaultDescription(state({ workspace: { mapped: false, slug: null, identityId: null, identityName: null, valid: false, error: null } })), /不注入/);
  assert.match(T.defaultDescription(state()), /alpha 当前默认：远/);
  assert.match(T.defaultDescription(state({ workspace: { mapped: true, slug: "ghost", identityId: null, identityName: null, valid: false, error: null } })), /不可用/);
});

test("currentChecked identifies which menu row is checked", () => {
  assert.deepEqual(plain(T.currentChecked(state())), { kind: "workspace", id: null, anchorId: null });
  assert.deepEqual(
    plain(T.currentChecked(state({ selection: { source: "pending", mode: "none", identityId: null, identityName: null } }))),
    { kind: "none", id: null, anchorId: null }
  );
  assert.deepEqual(
    plain(T.currentChecked(state({ selection: { source: "pending", mode: "identity", identityId: "beta", identityName: "青岚" } }))),
    { kind: "identity", id: "beta", anchorId: null }
  );
  assert.deepEqual(
    plain(T.currentChecked(state({ selection: { source: "pending", mode: "identity", identityId: "alpha", identityName: "远", anchorId: "old-1" } }))),
    { kind: "anchor", id: "alpha", anchorId: "old-1" }
  );
});

// ---------------------------------------------------------------------------
// Render smoke test: the registered component renders the loading chip
// ---------------------------------------------------------------------------

test("IdentityPicker renders a loading chip for a session and nothing without one", () => {
  let picked: ((props: Record<string, unknown>) => unknown) | null = null;
  bundle.module.apply({
    connection: { rpc: { call: async () => ({ ok: true, value: {} }) } },
    slots: {
      inject: (slot: string, cb: () => unknown) => (slot === "conversation.hero.options" ? cb() : () => {}),
      register: (def: unknown, comp: unknown) => {
        if ((def as { name?: string }).name === "conversation.hero.options") {
          picked = comp as (props: Record<string, unknown>) => unknown;
        }
        return () => {};
      },
    },
  });
  assert.ok(picked);
  const comp = picked as (props: Record<string, unknown>) => unknown;
  assert.equal(comp({}), null, "without a sessionId the picker renders nothing");

  bundle.hooks.reset();
  const tree = comp({ sessionId: "session-1", rpc: { call: async () => ({ ok: true, value: {} }) } }) as { type: unknown; children: unknown[] };
  assert.ok(tree && typeof tree === "object");
  const texts: string[] = [];
  const classes: string[] = [];
  const visit = (node: unknown): void => {
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) {
      for (const n of node) visit(n);
      return;
    }
    if (typeof node === "object") {
      const el = node as { type?: unknown; props?: Record<string, unknown>; children?: unknown[] };
      if (typeof el.type === "function") return; // leave child components unexpanded
      const cls = el.props && typeof el.props["className"] === "string" ? (el.props["className"] as string) : "";
      if (cls) classes.push(cls);
      const kids = el.children ?? [];
      for (const k of kids) {
        if (typeof k === "string" || typeof k === "number") texts.push(String(k));
        else visit(k);
      }
    }
  };
  visit(tree);
  assert.ok(classes.includes("ai-idp-chip"), `expected a chip; classes=${classes.join(",")} texts=${texts.join("|")}`);
  assert.ok(texts.includes("身份"));
  assert.ok(texts.includes("…"), "initial chip shows the loading ellipsis");
});

test("settings.section entry resolves the main session and mounts the picker embedded", () => {
  let settingsComp: ((props: Record<string, unknown>) => unknown) | null = null;
  bundle.module.apply({
    connection: { rpc: { call: async () => ({ ok: true, value: {} }) } },
    slots: {
      inject: (slot: string, cb: () => unknown) => (slot === "settings.section" ? cb() : () => {}),
      register: (def: unknown, comp: unknown) => {
        if ((def as { name?: string }).name === "settings.section") settingsComp = comp as (props: Record<string, unknown>) => unknown;
        return () => {};
      },
    },
  });
  assert.ok(settingsComp, "settings.section component must be registered");

  // The wrapper forwards standardProps (incl. useSessions) plus the captured rpc into SettingsSection.
  const render = (props: Record<string, unknown>) => {
    const wrapperEl = settingsComp!(props) as { type?: unknown; props?: Record<string, unknown> };
    assert.equal(typeof wrapperEl.type, "function");
    return (wrapperEl.type as (p: Record<string, unknown>) => unknown)(wrapperEl.props as Record<string, unknown>) as {
      type?: unknown;
      props?: Record<string, unknown>;
      children?: unknown[];
    };
  };

  // v1.3.0: the section is a global settings page; it must not resolve a main
  // session or fall back to the old "open a conversation first" hint.
  bundle.hooks.reset();
  const view = render({});
  assert.equal(view.type, "div");
  assert.ok(String(view.props?.className ?? "").includes("ai-idp-pop-embedded"));
  const texts: string[] = [];
  const walk = (node: unknown): void => {
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) { for (const n of node) walk(n); return; }
    if (typeof node !== "object") return;
    const el = node as { type?: unknown; props?: Record<string, unknown>; children?: unknown[] };
    if (typeof el.type === "function") return;
    const kids = el.children ?? [];
    for (const k of kids) {
      if (typeof k === "string" || typeof k === "number") texts.push(String(k));
      else walk(k);
    }
  };
  walk(view);
  assert.ok(texts.includes("Wakefile 设置"), `expected global settings title; got ${texts.join("|")}`);
  assert.ok(texts.includes("全局设置 · 不绑定任何会话"));
  assert.ok(!texts.some((t) => t.includes("打开一个会话")), "global settings must not depend on a session");
});

test("v1.2.3: embedded settings picker stays open after its initial load effect", () => {
  let picked: ((props: Record<string, unknown>) => unknown) | null = null;
  bundle.module.apply({
    connection: { rpc: { call: async () => ({ ok: false, error: { code: "TEST", message: "no" } }) } },
    slots: {
      inject: (slot: string, cb: () => unknown) => (slot === "conversation.hero.options" ? cb() : () => {}),
      register: (def: unknown, comp: unknown) => {
        if ((def as { name?: string }).name === "conversation.hero.options") {
          picked = comp as (props: Record<string, unknown>) => unknown;
        }
        return () => {};
      },
    },
  });
  assert.ok(picked);
  const comp = picked as (props: Record<string, unknown>) => unknown;
  bundle.hooks.reset();
  const props = { sessionId: "session-1", rpc: { call: async () => ({ ok: false, error: { code: "TEST", message: "no" } }) }, embedded: true };
  const first = comp(props) as { props?: Record<string, unknown> } | null;
  assert.ok(first, "embedded picker renders an inline panel on first render");
  assert.ok(String(first.props?.className).includes("ai-idp-pop-embedded"));
  bundle.hooks.runEffects();
  const second = comp(props) as { props?: Record<string, unknown> } | null;
  assert.ok(second, "initial load effect must not close the embedded settings panel");
  assert.ok(String(second.props?.className).includes("ai-idp-pop-embedded"));
});

test("v0.4.4: stateCache keeps newest 50 sessions and forgetState drops snapshots listing a deleted identity", () => {
  const H = bundle.module.__test as unknown as {
    stateCache: Map<string, unknown>;
    rememberState(sessionId: string, value: unknown): void;
    cachedState(sessionId: string): unknown;
    forgetState(sessionId: string, identityId: string): void;
  };
  H.stateCache.clear();
  for (let i = 0; i < 55; i++) H.rememberState("s" + i, { i, identities: { items: [] } });
  assert.equal(H.stateCache.size, 50);
  assert.equal(H.cachedState("s0"), null);
  assert.deepEqual(plain(H.cachedState("s54")), { i: 54, identities: { items: [] } });
  H.rememberState("with-alpha", { identities: { items: [{ id: "alpha" }, { id: "beta" }] } });
  H.forgetState("with-alpha", "alpha");
  assert.equal(H.cachedState("with-alpha"), null);
  H.stateCache.clear();
});

test("v0.4.4: returning to a cached session paints its ready frame first and still refreshes state in the background", async () => {
  const fresh = loadBundle();
  const H = fresh.module.__test as unknown as {
    stateCache: Map<string, unknown>;
    rememberState(sessionId: string, value: unknown): void;
  };
  let picked: ((props: Record<string, unknown>) => unknown) | null = null;
  fresh.module.apply({
    connection: { rpc: { call: async () => ({ ok: true, value: {} }) } },
    slots: {
      inject: (slot: string, cb: () => unknown) => (slot === "conversation.hero.options" ? cb() : () => {}),
      register: (def: unknown, comp: unknown) => {
        if ((def as { name?: string }).name === "conversation.hero.options") {
          picked = comp as (props: Record<string, unknown>) => unknown;
        }
        return () => {};
      },
    },
  });
  assert.ok(picked);
  const comp = picked as (props: Record<string, unknown>) => unknown;
  const cached = state({ sessionId: "cached-session" });
  H.stateCache.clear();
  H.rememberState("cached-session", cached);
  fresh.hooks.reset();
  let calls = 0;
  const rpc = {
    call: async () => {
      calls += 1;
      return { ok: true, value: state({ sessionId: "cached-session" }) };
    },
  };
  comp({ sessionId: "cached-session", rpc });
  fresh.hooks.runEffects();
  const tree = comp({ sessionId: "cached-session", rpc }) as unknown;
  const texts: string[] = [];
  const classes: string[] = [];
  const visit = (node: unknown): void => {
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) {
      for (const n of node) visit(n);
      return;
    }
    if (typeof node === "object") {
      const el = node as { type?: unknown; props?: Record<string, unknown>; children?: unknown[] };
      if (typeof el.type === "function") return;
      const cls = el.props && typeof el.props["className"] === "string" ? (el.props["className"] as string) : "";
      if (cls) classes.push(cls);
      for (const k of el.children ?? []) {
        if (typeof k === "string" || typeof k === "number") texts.push(String(k));
        else visit(k);
      }
    }
  };
  visit(tree);
  assert.ok(classes.includes("ai-idp-chip"));
  assert.ok(texts.includes("远"), `cached ready frame should already show the identity; texts=${texts.join("|")}`);
  assert.ok(!texts.includes("…"), "cached frame must not be replaced by a loading ellipsis");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls, 1, "a background state refresh must still be sent after the cached frame");
});

test("v0.4.5: catalog mirror survives a client reload and deleting an identity purges it", () => {
  const mem = new Map<string, string>();
  const storage = {
    getItem(key: string) {
      return mem.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      mem.set(key, value);
    },
  };
  const workspacePath = "C:\\work\\alpha";
  const catalog = state({
    sessionId: "seed-session",
    workspace: {
      mapped: true,
      slug: "alpha",
      identityId: "alpha",
      identityName: "远",
      valid: true,
      error: null,
      path: workspacePath,
    },
    identities: { items: [{ id: "alpha", name: "远" }, { id: "temp", name: "临时" }], invalid: [] },
  });
  type CatalogHooks = {
    catalogCache: { entries: Record<string, unknown> };
    rememberCatalog(value: unknown): void;
    rememberState(sessionId: string, value: unknown): void;
    seedForSession(sessionId: string, wsSnap: unknown): unknown;
    forgetState(sessionId: string, identityId: string): void;
  };
  const H1 = loadBundle({ localStorage: storage }).module.__test as unknown as CatalogHooks;
  H1.rememberCatalog(catalog);
  assert.ok(mem.has("wakefile.catalog.v1"), "catalog must be written through to localStorage");
  const wsSnap = { items: [{ path: workspacePath, sessionIds: ["new-1"] }] };

  // A fresh module (full reload) must seed the first new session from storage.
  const H2 = loadBundle({ localStorage: storage }).module.__test as unknown as CatalogHooks;
  const seeded = plain(H2.seedForSession("new-1", wsSnap)) as
    | { selection?: { identityId?: string; identityName?: string } }
    | null;
  assert.equal(seeded?.selection?.identityId, "alpha");
  assert.equal(seeded?.selection?.identityName, "远");

  // Deleting a cached identity must drop its catalog snapshot on disk too.
  H2.rememberState("seed-session", catalog);
  H2.forgetState("seed-session", "temp");
  assert.equal(H2.catalogCache.entries[workspacePath], undefined);
  const stored = JSON.parse(mem.get("wakefile.catalog.v1") ?? "{}") as { entries?: Record<string, unknown> };
  assert.equal(stored.entries?.[workspacePath], undefined);
  const H3 = loadBundle({ localStorage: storage }).module.__test as unknown as CatalogHooks;
  assert.equal(H3.seedForSession("new-2", { items: [{ path: workspacePath, sessionIds: ["new-2"] }] }), null);
});

test("v1.3.0 client: every rpcCall passes an explicit payload object", () => {
  // DSH 的 connection RPC 会把缺省 payload 判成 invalid client-request message。
  // 这里扫 shipped bundle，防止新增无参调用时再次静默回归。
  const bare = [...SOURCE.matchAll(/rpcCall\(rpc,\s*'([^']+)'\)/g)].map((m) => m[1]);
  assert.deepEqual(bare, []);
});
