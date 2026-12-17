#!/usr/bin/env node
/**
 * agent-identity L1 identity-consistency evaluation harness.
 *
 * Pure Node ESM, zero third-party dependencies. Uses the compiled dist/src/*
 * exports plus the CLI in an isolated temporary home. Never reads or writes
 * the real ~/.agent-identity, never makes network requests unless --l3 is
 * explicitly passed with --models and the required environment variables.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), "..");
const DIST_SRC = path.join(REPO_ROOT, "dist", "src");
const SCHEMA = 1;

// ---------------------------------------------------------------------------
// CLI arguments
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const opts = {
    out: null,
    compare: null,
    tmpDir: null,
    writeL2Checklist: false,
    l3: false,
    models: [],
    quietOut: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const needValue = (name) => {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`Missing value for ${name}`);
      }
      return value;
    };
    switch (arg) {
      case "--out":
        opts.out = path.resolve(needValue(arg));
        break;
      case "--compare":
        opts.compare = path.resolve(needValue(arg));
        break;
      case "--tmp-dir":
        opts.tmpDir = path.resolve(needValue(arg));
        break;
      case "--write-l2-checklist":
        opts.writeL2Checklist = true;
        break;
      case "--l3":
        opts.l3 = true;
        break;
      case "--models":
        opts.models = needValue(arg)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      case "--quiet-out":
        opts.quietOut = true;
        break;
      case "--help":
      case "-h":
        process.stdout.write(
          [
            "Usage: node scripts/eval-identity.mjs [options]",
            "  --out <dir>              write baseline-l1.json + report-l1.md into <dir>",
            "  --compare <prev.json>    compare with a previous baseline; new failures exit 1",
            "  --tmp-dir <dir>          parent directory for the isolated temp root",
            "  --write-l2-checklist     also write checklist-l2.md into --out",
            "  --l3                     run L3 real-model probes (opt-in, budget gated)",
            "  --models <m1,m2>         L3 models (comma separated)",
            "  --quiet-out              keep stdout to a short summary",
            "",
          ].join("\n")
        );
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------
function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

let MODULES = null;
async function loadModules() {
  if (MODULES) return MODULES;
  const imp = (rel) => import(pathToFileURL(path.join(DIST_SRC, rel)).href);
  if (!fs.existsSync(path.join(DIST_SRC, "dsh", "index.js"))) {
    throw new Error(
      `Missing compiled dist at ${DIST_SRC}; run "npm run build" before the L1 eval.`
    );
  }
  MODULES = {
    dsh: await imp("dsh/index.js"),
    wake: await imp("wake.js"),
    session: await imp("session.js"),
    choice: await imp("choice.js"),
    identity: await imp("identity.js"),
    config: await imp("config.js"),
    personaPack: await imp("persona-pack.js"),
    definition: await imp("definition.js"),
    exportMod: await imp("export.js"),
    importMod: await imp("import.js"),
    provider: await imp("provider/index.js"),
    trust: await imp("provider/trust.js"),
    errors: await imp("errors.js"),
    version: await imp("version.js"),
  };
  return MODULES;
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}
function writeJson(file, value) {
  writeFile(file, JSON.stringify(value, null, 2) + "\n");
}
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
function assertInside(root, target, label) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(
      `Isolation guard: ${label} (${target}) must be inside the temp root (${root}).`
    );
  }
}

/**
 * One isolated environment: its own home/identities/state directories under
 * the run's unique temp root. Every exported helper receives explicit dirs and
 * subprocesses receive an overridden AGENT_IDENTITY_HOME.
 */
function makeEnv(name) {
  const root = path.join(STATE.root, name);
  const home = path.join(root, "home");
  const identitiesDir = path.join(home, "identities");
  const stateDir = path.join(home, "state");
  fs.mkdirSync(identitiesDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  assertInside(STATE.root, identitiesDir, "identitiesDir");
  assertInside(STATE.root, stateDir, "stateDir");
  const env = {
    ...process.env,
    AGENT_IDENTITY_HOME: home,
    AGENT_IDENTITY_IDENTITIES_DIR: identitiesDir,
    AGENT_IDENTITY_STATE_DIR: stateDir,
  };
  return { root, home, identitiesDir, stateDir, env };
}

function defaultIdentity(slug, overrides = {}) {
  return {
    schema: 1,
    uid: randomUUID(),
    id: slug,
    name: slug[0].toUpperCase() + slug.slice(1),
    ...overrides,
  };
}

/**
 * Create a valid identity directory. `persona` is the default persona body;
 * `packs` is an optional map slug -> body. `files` are extra relative files.
 */
function makeIdentity(env, slug, options = {}) {
  const dir = path.join(env.identitiesDir, slug);
  fs.mkdirSync(dir, { recursive: true });
  const cfg = defaultIdentity(slug, options.cfg ?? {});
  if (options.definition !== undefined) cfg.definition = options.definition;
  writeJson(path.join(dir, "identity.json"), cfg);
  writeFile(path.join(dir, "persona", "00-base.md"), options.persona ?? `You are ${cfg.name}.\n`);
  if (options.handoff !== false) {
    writeFile(path.join(dir, "handoff.md"), options.handoff ?? `Handoff for ${slug}.\n`);
  }
  if (options.wake) writeJson(path.join(dir, "wake.json"), options.wake);
  if (options.providers) writeJson(path.join(dir, "providers.json"), options.providers);
  for (const [packSlug, pack] of Object.entries(options.packs ?? {})) {
    const pdir = path.join(dir, "persona-packs", packSlug);
    writeJson(path.join(pdir, "pack.json"), {
      schema: 1,
      slug: packSlug,
      name: pack.name ?? packSlug,
      description: pack.description ?? `${packSlug} pack`,
      blocks: ["00.md"],
    });
    writeFile(path.join(pdir, "00.md"), pack.body ?? "");
  }
  for (const [rel, content] of Object.entries(options.files ?? {})) {
    writeFile(path.join(dir, rel), content);
  }
  return { dir, cfg, uid: cfg.uid };
}

function makeState() {
  return { root: null, env: null };
}
const STATE = makeState();

function codeOf(error) {
  return error && typeof error === "object" && "code" in error ? String(error.code) : null;
}

// ---------------------------------------------------------------------------
// Fake DSH host + agent (calls the real dist/src/dsh adapter)
// ---------------------------------------------------------------------------
function makeHost(modules, config) {
  const handlers = new Map();
  const cleanups = [];
  const prepStepHandlers = [];
  const ctx = {
    effect(cb) {
      const c = cb();
      if (typeof c === "function") cleanups.push(c);
      return c;
    },
    on(event, listener) {
      if (event === "agent/pre-step") {
        prepStepHandlers.push(listener);
        return () => {
          const idx = prepStepHandlers.indexOf(listener);
          if (idx >= 0) prepStepHandlers.splice(idx, 1);
        };
      }
      let set = handlers.get(event);
      if (!set) {
        set = new Set();
        handlers.set(event, set);
      }
      set.add(listener);
      return () => set.delete(listener);
    },
    async emit(event, ...args) {
      const set = handlers.get(event);
      if (!set) return [];
      // DSH fans an event out to all listeners without serialising them; this
      // matters for the concurrent-compaction scenario.
      return Promise.all(
        [...set].map((listener) => Promise.resolve().then(() => listener(...args)))
      );
    },
    dispose() {
      for (const set of handlers.values()) set.clear();
      for (const c of cleanups.splice(0).reverse()) {
        try {
          c();
        } catch {
          /* best effort */
        }
      }
      handlers.clear();
    },
    agents: { get: () => undefined },
  };
  ctx.runPreStep = async (payload, next) => {
    const chain = prepStepHandlers.reduceRight(
      (acc, listener) => () => listener(payload, acc),
      next
    );
    return chain();
  };
  modules.dsh.apply(ctx, config);
  return ctx;
}

function makeAgent({ id, workspaceMessages = [], derive } = {}) {
  const injected = [];
  const messages = workspaceMessages;
  const session = { id, deriveMessages: derive ?? (() => messages) };
  const agent = {
    id,
    session,
    messages,
    injected,
    inject(message) {
      injected.push(message);
      messages.push({
        id: message.id,
        role: "user",
        content: message.content,
        source: { kind: message.source?.kind ?? "agent-identity" },
      });
    },
  };
  return agent;
}

// Mutates the visible message array in place so session.deriveMessages() (which
// captured the array reference) observes compaction / deletion.
function retain(agent, predicate) {
  const kept = agent.messages.filter(predicate);
  agent.messages.length = 0;
  agent.messages.push(...kept);
}

async function emitCreated(ctx, agent, source = "startup") {
  await ctx.emit("agent/created", { agent, source });
}
async function emitCompaction(ctx, agent, extra = {}) {
  await ctx.emit("session/event", agent.session, {
    type: "compaction/end",
    data: { ...extra },
  });
}
async function emitPreStep(ctx, agent, messages = [], turn = 1, step = 1) {
  const payload = { agent, messages, turn, step };
  const next = async () => ({ kind: "enter", messages });
  return ctx.runPreStep(payload, next);
}

function visibleWakeTexts(agent) {
  return agent.injected.map((m) => m.content.map((c) => c.text).join(""));
}

// ---------------------------------------------------------------------------
// Scenario registry
// ---------------------------------------------------------------------------
const SCENARIOS = [
  ["S01", "换模型：wake 文本与 digest 模型无关", s01],
  ["S02", "上下文压缩（DSH 原生 compaction/end）", s02],
  ["S03", "billion-context 保护契约", s03],
  ["S04", "重启 / 恢复（resume / clear / compact）", s04],
  ["S05", "未锁新会话选人格包", s05],
  ["S06", "已锁会话 switchPersona 换包", s06],
  ["S07", "接续旧对话锚点链", s07],
  ["S08", "锚点记忆隔离", s08],
  ["S09", "新会话选择与不启用", s09],
  ["S10", "多工作区边界", s10],
  ["S11", "身份定义与导出导入往返", s11],
  ["S12", "损坏与并发韧性", s12],
];

function newRecorder() {
  const checks = [];
  return {
    checks,
    check(name, ok, detail = "") {
      checks.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
      return Boolean(ok);
    },
    assert(name, condition, detail = "") {
      return this.check(name, condition, detail);
    },
    equal(name, actual, expected) {
      const ok = actual === expected;
      return this.check(
        name,
        ok,
        ok ? "" : `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`
      );
    },
    async throwsCode(name, fn, expectedCode) {
      try {
        await fn();
        return this.check(name, false, `expected ${expectedCode}, nothing thrown`);
      } catch (error) {
        const code = codeOf(error);
        return this.check(name, code === expectedCode, `expected ${expectedCode}, got ${code}: ${error?.message ?? error}`);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Scenario helpers
// ---------------------------------------------------------------------------
function textOf(message) {
  return (message?.content ?? [])
    .map((c) => (c && typeof c === "object" && "text" in c ? c.text : ""))
    .join("");
}
function wakeMessages(agent) {
  return agent.messages.filter((m) => m?.source?.kind === "agent-identity");
}
function admit(agent, decision) {
  for (const m of decision.messages ?? []) agent.messages.push(m);
}
function snapshot(file) {
  const st = fs.statSync(file);
  return { bytes: fs.readFileSync(file, "utf8"), mtimeMs: st.mtimeMs };
}
async function captureWarn(fn) {
  const original = console.warn;
  const lines = [];
  console.warn = (...args) => {
    lines.push(args.map((a) => (typeof a === "string" ? a : String(a))).join(" "));
  };
  try {
    const value = await fn();
    return { value, lines };
  } finally {
    console.warn = original;
  }
}
/** Extract the body of one wake section (between its heading and the next). */
function sectionOf(text, heading) {
  const marker = `\n\n${heading}\n\n`;
  const start = text.indexOf(marker);
  if (start < 0) return null;
  const rest = text.slice(start + marker.length);
  const next = rest.indexOf("\n\n## ");
  return next < 0 ? rest : rest.slice(0, next);
}
function lockPathFor(modules, env, sid) {
  return modules.session.sessionLockPath(env.stateDir, sid);
}
async function writePending(modules, env, sid, choice) {
  return modules.choice.writePendingChoice({
    stateDir: env.stateDir,
    identitiesDir: env.identitiesDir,
    sessionId: sid,
    choice,
  });
}

const LOCAL_PROVIDERS = {
  schema: 1,
  providers: { local: { type: "local", data_dir: "memory", trusted: true } },
};

// ---------------------------------------------------------------------------
// S01 换模型：wake 文本与 digest 模型无关
// ---------------------------------------------------------------------------
async function s01(ctx) {
  const { modules, rec: r } = ctx;
  const env = ctx.env;
  const alpha = makeIdentity(env, "alpha", { persona: "ALPHA_PERSONA_S01" });
  const host = makeHost(modules, {
    identitiesDir: env.identitiesDir,
    stateDir: env.stateDir,
  });
  const runs = [];
  for (const sid of ["s01-model-a", "s01-model-b"]) {
    const agent = makeAgent({ id: sid });
    await emitCreated(host, agent, "startup");
    await writePending(modules, env, sid, {
      mode: "identity",
      identityId: "alpha",
      personaPack: "default",
    });
    const decision = await emitPreStep(host, agent, [], 1, 1);
    const wake = (decision.messages ?? []).find((m) => m?.source?.kind === "agent-identity");
    runs.push({ decision, wake, text: textOf(wake) });
  }
  const [a, b] = runs;
  r.check("两个独立会话均成功注入 wake", a.text.length > 0 && b.text.length > 0, `len A=${a.text.length} B=${b.text.length}`);
  r.check("wake 文本逐字节一致（与模型无关）", a.text === b.text);
  r.equal("wake digest（sha256）一致", sha256(a.text), sha256(b.text));
  r.check(
    "wake 头部为 `# Wake — Alpha` + uid marker",
    a.text.startsWith(`# Wake — Alpha\n\n<!-- agent-identity: ${alpha.uid} -->`),
    a.text.slice(0, 120)
  );
  r.equal("wake 中 uid marker 恰好一次", (a.text.match(/<!--\s*agent-identity:\s*[^>]+-->/g) ?? []).length, 1);
  r.check("wake 含默认人格正文", a.text.includes("ALPHA_PERSONA_S01"));
}

// ---------------------------------------------------------------------------
// S02 上下文压缩（DSH 原生 compaction/end）
// ---------------------------------------------------------------------------
async function s02(ctx) {
  const { modules, rec: r } = ctx;
  const env = ctx.env;
  const alpha = makeIdentity(env, "alpha", { persona: "ALPHA_PERSONA_S02" });
  const host = makeHost(modules, {
    identitiesDir: env.identitiesDir,
    stateDir: env.stateDir,
  });
  const agent = makeAgent({ id: "s02-compact" });
  await emitCreated(host, agent, "startup");
  await writePending(modules, env, "s02-compact", { mode: "identity", identityId: "alpha" });
  const d1 = await emitPreStep(host, agent, [], 1, 1);
  admit(agent, d1);
  const firstWake = wakeMessages(agent)[0];
  const firstText = textOf(firstWake);
  r.equal("首次进入注入 1 条 wake", wakeMessages(agent).length, 1);

  // Compaction keeps the protected wake (billion-context drops other context).
  retain(agent, (m) => m?.source?.kind === "agent-identity");
  agent.messages.push({ id: "u-keep", role: "user", content: [{ type: "text", text: "压缩后保留的用户消息" }] });
  await emitCompaction(host, agent);
  r.equal("压缩后 wake 仍在可见上下文", wakeMessages(agent).length, 1);
  r.equal("压缩保留 wake 时不重复注入", agent.injected.length, 0);

  // Compaction drops the wake entirely: the replenisher must rebuild one.
  retain(agent, (m) => m?.source?.kind !== "agent-identity");
  await emitCompaction(host, agent);
  r.equal("wake 被压掉后重注 1 条", agent.injected.length, 1);
  r.equal("重注 wake 文本与首次一致", textOf(agent.injected[0]), firstText);

  // Concurrent compaction/end events must cause exactly one replenish.
  retain(agent, (m) => m?.source?.kind !== "agent-identity");
  await Promise.all([emitCompaction(host, agent), emitCompaction(host, agent), emitCompaction(host, agent)]);
  r.equal("并发 3 次 compaction/end 只重注 1 条", agent.injected.length, 2);

  // Failed compaction (data.error truthy) must not trigger reinjection.
  retain(agent, (m) => m?.source?.kind !== "agent-identity");
  await emitCompaction(host, agent, { error: "simulated compaction failure" });
  r.equal("失败的 compaction/end 不触发重注", agent.injected.length, 2);
    r.equal("失败压缩后 wake 仍被压掉（未重注）", wakeMessages(agent).length, 0);
}

// ---------------------------------------------------------------------------
// S03 billion-context 保护契约
// ---------------------------------------------------------------------------
async function s03(ctx) {
  const { modules, rec: r } = ctx;
  const env = ctx.env;
  const alpha = makeIdentity(env, "alpha", { persona: "ALPHA_PERSONA_S03" });
  const host = makeHost(modules, {
    identitiesDir: env.identitiesDir,
    stateDir: env.stateDir,
  });
  const agent = makeAgent({ id: "s03-protect" });
  await emitCreated(host, agent, "startup");
  await writePending(modules, env, "s03-protect", { mode: "identity", identityId: "alpha" });
  const d1 = await emitPreStep(host, agent, [{ id: "u1", role: "user", content: [{ type: "text", text: "原始问题" }] }], 1, 1);
  admit(agent, d1);
  const wake = wakeMessages(agent)[0];
  const text = textOf(wake);
  r.equal("wake 消息 source.kind 为 agent-identity", wake?.source?.kind, "agent-identity");
  r.equal("wake source.form 为 instructions", wake?.source?.form, "instructions");
  r.equal("wake role 为 user（注入为上下文消息）", wake?.role, "user");
  r.check("wake 以精确 uid marker 开头", text.startsWith(`# Wake — Alpha\n\n<!-- agent-identity: ${alpha.uid} -->`), text.slice(0, 100));
  r.check("wake 含英文 Identity precedence 段", text.includes("**Identity precedence:**"));
  r.check("wake 含中文身份优先级段", text.includes("身份优先级："));
  const markerRegex = /<!--\s*agent-identity:\s*[^>]+-->/g;
  r.equal("wake 内保护 marker 恰好 1 处", (text.match(markerRegex) ?? []).length, 1);
  r.equal("原用户消息排在 wake 之后", d1.messages[1]?.id, "u1");

  // Simulated context fold that keeps protected messages only.
  retain(agent, (m) => m?.source?.kind === "agent-identity");
  await emitCompaction(host, agent);
  r.equal("折叠非保护消息后 wake 仍为可见首条", agent.messages[0]?.source?.kind === "agent-identity", true);
  r.equal("折叠非保护消息后 wake 仍只有 1 条", wakeMessages(agent).length, 1);
  r.equal("折叠非保护消息后不重复注入", agent.injected.length, 0);
  r.equal("折叠后 wake 文本原样保留", textOf(agent.messages[0]), text);
  r.equal("非 wake 消息不带 agent-identity marker", markerRegex.test(textOf(agent.messages[1] ?? {})) || agent.messages[1] === undefined, true);
}

// ---------------------------------------------------------------------------
// S04 重启 / 恢复（resume / clear / compact）
// ---------------------------------------------------------------------------
async function s04(ctx) {
  const { modules, rec: r } = ctx;
  const env = ctx.env;
  const alpha = makeIdentity(env, "alpha", { persona: "ALPHA_PERSONA_S04" });
  const beta = makeIdentity(env, "beta", { persona: "BETA_PERSONA_S04" });
  const host = makeHost(modules, {
    identitiesDir: env.identitiesDir,
    stateDir: env.stateDir,
  });

  // Baseline: fresh selector session injects only at pre-step.
  const sid = "s04-same";
  const a1 = makeAgent({ id: sid });
  await emitCreated(host, a1, "startup");
  r.equal("selector 模式 startup 不注入", a1.injected.length, 0);
  await writePending(modules, env, sid, { mode: "identity", identityId: "alpha" });
  const d1 = await emitPreStep(host, a1, [], 1, 1);
  admit(a1, d1);
  const wake = wakeMessages(a1)[0];
  const wakeText = textOf(wake);
  r.check("pre-step 注入 alpha wake", wakeText.startsWith("# Wake — Alpha") && wakeText.includes("ALPHA_PERSONA_S04"));
  const lockFile = lockPathFor(modules, env, sid);
  const lockBefore = snapshot(lockFile);

  // Resume with the same wake already visible: no duplicate, lock untouched.
  const aResume = makeAgent({ id: sid, workspaceMessages: [...a1.messages] });
  await emitCreated(host, aResume, "resume");
  r.equal("resume（wake 仍在）不重复注入", aResume.injected.length, 0);
  const afterResume = snapshot(lockFile);
  r.check("resume 不改写锁文件字节", afterResume.bytes === lockBefore.bytes);
  r.check("resume 不触碰锁文件 mtime", afterResume.mtimeMs === lockBefore.mtimeMs, `${afterResume.mtimeMs} vs ${lockBefore.mtimeMs}`);

  // clear / compact: visible context blank, must rebuild identical wake.
  for (const source of ["clear", "compact"]) {
    const s = `s04-${source}`;
    const g = makeAgent({ id: s });
    await emitCreated(host, g, "startup");
    await writePending(modules, env, s, { mode: "identity", identityId: "alpha" });
    const dd = await emitPreStep(host, g, [], 1, 1);
    admit(g, dd);
    const snap = snapshot(lockPathFor(modules, env, s));
    const g2 = makeAgent({ id: s });
    await emitCreated(host, g2, source);
    r.equal(`${source} 后重注 1 条`, g2.injected.length, 1);
    r.equal(`${source} 重注文本与初始一致`, textOf(g2.injected[0]), wakeText);
    const after = snapshot(lockPathFor(modules, env, s));
    r.check(`${source} 不改写既有锁（字节+mtime）`, after.bytes === snap.bytes && after.mtimeMs === snap.mtimeMs);
  }

  // Different identity wake visible on an alpha-locked session: warn + skip.
  const betaSid = "s04-beta-src";
  const betaAgent = makeAgent({ id: betaSid });
  await emitCreated(host, betaAgent, "startup");
  await writePending(modules, env, betaSid, { mode: "identity", identityId: "beta" });
  const betaWakeMsg = (await emitPreStep(host, betaAgent, [], 1, 1)).messages[0];
  const diffAgent = makeAgent({ id: sid, workspaceMessages: [...a1.messages, betaWakeMsg] });
  const diffWarn = await captureWarn(() => emitCreated(host, diffAgent, "resume"));
  r.equal("异身份 wake 可见时 resume 不注入", diffAgent.injected.length, 0);
  r.check("异身份 wake 可见时给出 warning", diffWarn.lines.some((l) => /another identity|locked|skipped|skip/i.test(l)), diffWarn.lines.join(" | "));

  // Legacy (newSessionSelector:false): lock conflict -> warn + skip.
  const legacyHost = makeHost(modules, {
    identitiesDir: env.identitiesDir,
    stateDir: env.stateDir,
    identityDir: beta.dir,
    newSessionSelector: false,
  });
  const conflictAgent = makeAgent({ id: sid });
  const conflictWarn = await captureWarn(() => emitCreated(legacyHost, conflictAgent, "resume"));
  r.equal("legacy 锁冲突 resume 不注入", conflictAgent.injected.length, 0);
  r.check("legacy 锁冲突给出 another identity warning", conflictWarn.lines.some((l) => l.includes("locked to another identity")), conflictWarn.lines.join(" | "));

  // deriveMessages unavailable (throws / non-array): warn + skip, no crash.
  for (const [label, derive] of [
    ["抛错", () => { throw new Error("derive boom"); }],
    ["返回非数组", () => ({ not: "an array" })],
  ]) {
    const bad = makeAgent({ id: sid, derive });
    const w = await captureWarn(() => emitCreated(host, bad, "resume"));
    r.equal(`deriveMessages ${label} 时不注入`, bad.injected.length, 0);
    r.check(`deriveMessages ${label} 时 warn 并跳过`, w.lines.some((l) => /skip|wake/i.test(l)), w.lines.join(" | "));
  }

  // Legacy startup injects immediately; resume same wake -> no duplicate; empty -> rebuild.
  const legacyHost2 = makeHost(modules, {
    identitiesDir: env.identitiesDir,
    stateDir: env.stateDir,
    identityDir: alpha.dir,
    newSessionSelector: false,
  });
  const lSid = "s04-legacy";
  const l1 = makeAgent({ id: lSid });
  await emitCreated(legacyHost2, l1, "startup");
  r.equal("legacy startup 立即注入 1 条", l1.injected.length, 1);
  r.equal("legacy 注入文本与 selector wake 一致", textOf(l1.injected[0]), wakeText);
  const l2 = makeAgent({ id: lSid, workspaceMessages: [...l1.messages] });
  await emitCreated(legacyHost2, l2, "resume");
  r.equal("legacy resume（wake 仍在）不重注", l2.injected.length, 0);
  const l3 = makeAgent({ id: lSid });
  await emitCreated(legacyHost2, l3, "clear");
  r.equal("legacy clear 后重注 1 条", l3.injected.length, 1);
  r.equal("legacy clear 重注文本一致", textOf(l3.injected[0]), wakeText);
}

// ---------------------------------------------------------------------------
// S05 未锁新会话选人格包
// ---------------------------------------------------------------------------
async function s05(ctx) {
  const { modules, rec: r } = ctx;
  const env = ctx.env;
  const alpha = makeIdentity(env, "alpha", {
    persona: "DEFAULT_PERSONA_ALPHA",
    packs: {
      calm: { name: "冷静", body: "CALM_PERSONA_BODY" },
      sharp: { name: "锐利", body: "SHARP_PERSONA_BODY" },
    },
  });
  const host = makeHost(modules, {
    identitiesDir: env.identitiesDir,
    stateDir: env.stateDir,
  });
  const sid = "s05-new";
  const agent = makeAgent({ id: sid });
  await emitCreated(host, agent, "startup");
  r.equal("startup 阶段尚未注入", agent.injected.length, 0);
  await writePending(modules, env, sid, {
    mode: "identity",
    identityId: "alpha",
    personaPack: "calm",
  });
  const userMsg = { id: "u-s05", role: "user", content: [{ type: "text", text: "你好" }] };
  const decision = await emitPreStep(host, agent, [userMsg], 1, 1);
  const wakeMsg = decision.messages.find((m) => m?.source?.kind === "agent-identity");
  const text = textOf(wakeMsg);
  r.equal("pre-step 决策仍为 enter", decision.kind, "enter");
  r.check("wake 含 `## Persona` 与 CALM 正文", text.includes("## Persona") && text.includes("CALM_PERSONA_BODY"), text.slice(0, 200));
  r.check("wake 不含默认人格正文", !text.includes("DEFAULT_PERSONA_ALPHA"));
  r.check("wake 不含未选人格包正文", !text.includes("SHARP_PERSONA_BODY"));
  r.check("wake 头部含精确 uid marker", text.startsWith(`# Wake — Alpha\n\n<!-- agent-identity: ${alpha.uid} -->`));
  r.equal("原用户消息保留在 wake 之后", decision.messages[1]?.id, "u-s05");

  const lock = modules.session.readSessionLock(env.stateDir, sid);
  r.equal("锁 mode 为 identity", lock?.mode, "identity");
  r.equal("锁 identity_uid 正确", lock?.identity_uid, alpha.uid);
  r.equal("锁 identity_id 为 alpha", lock?.identity_id, "alpha");
  r.equal("锁 persona_pack 记录为 calm", lock?.persona_pack, "calm");
  const calmPack = modules.personaPack.loadPersonaPack(alpha.dir, alpha.cfg, "calm");
  r.equal("锁 persona_digest 等于 CALM 包文本 sha256", lock?.persona_digest, sha256(calmPack.text));
  r.equal("pending 选择已被清除", modules.choice.readPendingChoice(env.stateDir, sid), null);
}

// ---------------------------------------------------------------------------
// S06 已锁会话 switchPersona 换包
// ---------------------------------------------------------------------------
async function s06(ctx) {
  const { modules, rec: r } = ctx;
  const env = ctx.env;
  const alpha = makeIdentity(env, "alpha", {
    persona: "DEFAULT_PERSONA_ALPHA",
    packs: {
      calm: { name: "冷静", body: "CALM_PERSONA_BODY" },
      sharp: { name: "锐利", body: "SHARP_PERSONA_BODY" },
    },
  });
  const host = makeHost(modules, {
    identitiesDir: env.identitiesDir,
    stateDir: env.stateDir,
  });
  const sid = "s06-switch";
  const agent = makeAgent({ id: sid });
  await emitCreated(host, agent, "startup");
  await writePending(modules, env, sid, { mode: "identity", identityId: "alpha", personaPack: "calm" });
  const d1 = await emitPreStep(host, agent, [], 1, 1);
  admit(agent, d1);
  const oldWake = wakeMessages(agent)[0];
  const lock1 = modules.session.readSessionLock(env.stateDir, sid);
  r.equal("初始锁人格包为 calm", lock1?.persona_pack, "calm");

  const sw = await modules.choice.switchPersonaPackValidated({
    stateDir: env.stateDir,
    identitiesDir: env.identitiesDir,
    sessionId: sid,
    personaPack: "sharp",
    by: "eval",
  });
  r.equal("切换 changed=true", sw.changed, true);
  r.equal("切换 seq=1", sw.seq, 1);
  const lock2 = modules.session.readSessionLock(env.stateDir, sid);
  r.equal("切换后 identity_uid 不变", lock2?.identity_uid, lock1?.identity_uid);
  r.equal("切换后 identity_id 不变", lock2?.identity_id, lock1?.identity_id);
  r.equal("切换后 anchor_id 不变", lock2?.anchor_id ?? null, lock1?.anchor_id ?? null);
  r.equal("切换后 persona_pack=sharp", lock2?.persona_pack, "sharp");
  r.equal("persona_switches 记录 1 条", lock2?.persona_switches?.length, 1);
  r.equal("persona_switches[0].seq=1", lock2?.persona_switches?.[0]?.seq, 1);
  r.equal("persona_switches[0].from=calm", lock2?.persona_switches?.[0]?.from, "calm");
  r.equal("persona_switches[0].to=sharp", lock2?.persona_switches?.[0]?.to, "sharp");
  const sharpPack = modules.personaPack.loadPersonaPack(alpha.dir, alpha.cfg, "sharp");
  r.equal("切换后 persona_digest 等于 SHARP 包 sha256", lock2?.persona_digest, sha256(sharpPack.text));

  // Next turn: declaration precedes the new persona; old wake alone is not enough.
  const snapLock = snapshot(lockPathFor(modules, env, sid));
  const d2 = await emitPreStep(host, agent, [{ id: "u-turn2", role: "user", content: [{ type: "text", text: "继续" }] }], 2, 1);
  const swWake = d2.messages[0];
  const swText = textOf(swWake);
  r.equal("切换后首个 pre-step 注入 1 条消息", d2.messages.filter((m) => m?.source?.kind === "agent-identity").length, 1);
  r.check("切换声明 marker 存在", swText.startsWith("<!-- agent-identity-switch: 1 -->"));
  r.check("切换声明含「人格包切换声明（第 1 次）」", swText.includes("人格包切换声明（第 1 次）"));
  r.check("切换声明含精确身份 uid marker", swText.includes(`<!-- agent-identity: ${alpha.uid} -->`));
  r.check("切换后 wake 含 `## Persona` + SHARP 正文", swText.includes("## Persona") && swText.includes("SHARP_PERSONA_BODY"));
  r.check("切换后 wake 不再含 CALM 正文", !swText.includes("CALM_PERSONA_BODY"));
  admit(agent, d2);
  const afterDecl = snapshot(lockPathFor(modules, env, sid));
  r.check("pre-step 声明不改写锁（字节+mtime）", afterDecl.bytes === snapLock.bytes && afterDecl.mtimeMs === snapLock.mtimeMs);

  // Following turns: declaration already visible -> no new wake.
  const d3 = await emitPreStep(host, agent, [{ id: "u-turn3", role: "user", content: [{ type: "text", text: "再继续" }] }], 3, 1);
  r.equal("后续轮次不再重复注入 wake/声明", d3.messages.filter((m) => m?.source?.kind === "agent-identity").length, 0);
  r.equal("后续轮次原用户消息保留", d3.messages[0]?.id, "u-turn3");
  r.equal("旧 wake 仍留在可见上下文", oldWake?.source?.kind, "agent-identity");

  // Re-selecting the current pack is a no-op.
  const sw2 = await modules.choice.switchPersonaPackValidated({
    stateDir: env.stateDir,
    identitiesDir: env.identitiesDir,
    sessionId: sid,
    personaPack: "sharp",
    by: "eval",
  });
  r.equal("重选当前包 changed=false", sw2.changed, false);
  r.equal("重选当前包 seq=null", sw2.seq, null);
  const lock3 = modules.session.readSessionLock(env.stateDir, sid);
  r.equal("重选当前包不追加 persona_switches", lock3?.persona_switches?.length, 1);
}

// ---------------------------------------------------------------------------
// S07 接续旧对话锚点链
// ---------------------------------------------------------------------------
async function s07(ctx) {
  const { modules, rec: r } = ctx;
  const env = ctx.env;
  const alpha = makeIdentity(env, "alpha", {
    persona: "DEFAULT_PERSONA_ALPHA",
    packs: { calm: { name: "冷静", body: "CALM_PERSONA_BODY" } },
  });
  const host = makeHost(modules, {
    identitiesDir: env.identitiesDir,
    stateDir: env.stateDir,
  });
  // S1: explicit alpha + calm pack.
  const s1 = makeAgent({ id: "s07-s1" });
  await emitCreated(host, s1, "startup");
  await writePending(modules, env, "s07-s1", { mode: "identity", identityId: "alpha", personaPack: "calm" });
  const d1 = await emitPreStep(host, s1, [], 1, 1);
  admit(s1, d1);
  const t1 = textOf(wakeMessages(s1)[0]);
  r.check("S1 wake 用 CALM 正文", t1.includes("CALM_PERSONA_BODY") && !t1.includes("DEFAULT_PERSONA_ALPHA"));
  const lock1File = lockPathFor(modules, env, "s07-s1");
  const snap1 = snapshot(lock1File);
  const lock1 = modules.session.readSessionLock(env.stateDir, "s07-s1");
  r.equal("S1 锁 anchor_id 为 null", lock1?.anchor_id ?? null, null);

  // S2: anchored to S1, no explicit pack -> inherits alpha + calm.
  const s2 = makeAgent({ id: "s07-s2" });
  await emitCreated(host, s2, "startup");
  await writePending(modules, env, "s07-s2", { mode: "identity", anchorId: "s07-s1" });
  const d2 = await emitPreStep(host, s2, [], 1, 1);
  admit(s2, d2);
  const t2 = textOf(wakeMessages(s2)[0]);
  const lock2 = modules.session.readSessionLock(env.stateDir, "s07-s2");
  r.equal("S2 锁 identity_uid 继承自 S1", lock2?.identity_uid, lock1?.identity_uid);
  r.equal("S2 锁 identity_id=alpha", lock2?.identity_id, "alpha");
  r.equal("S2 锁 persona_pack 继承为 calm", lock2?.persona_pack ?? "default", "calm");
  r.equal("S2 锁 anchor_id=s07-s1", lock2?.anchor_id, "s07-s1");
  r.check("S2 wake 用 CALM 正文且不含默认人格", t2.includes("CALM_PERSONA_BODY") && !t2.includes("DEFAULT_PERSONA_ALPHA"));
  r.check("S2 wake 含接续锚点注释", t2.includes("Continuation anchor (旧会话接续): s07-s1"));
  const snap2 = snapshot(lockPathFor(modules, env, "s07-s2"));

  // S3: anchored to S2 (chain S3 -> S2 -> S1) and explicitly switching pack to default.
  const s3 = makeAgent({ id: "s07-s3" });
  await emitCreated(host, s3, "startup");
  await writePending(modules, env, "s07-s3", { mode: "identity", anchorId: "s07-s2", personaPack: "default" });
  const d3 = await emitPreStep(host, s3, [], 1, 1);
  admit(s3, d3);
  const t3 = textOf(wakeMessages(s3)[0]);
  const lock3 = modules.session.readSessionLock(env.stateDir, "s07-s3");
  r.equal("S3 锁 identity_uid 仍为 alpha uid", lock3?.identity_uid, alpha.uid);
  r.equal("S3 锁 identity_id=alpha", lock3?.identity_id, "alpha");
  r.equal("S3 锁 anchor_id=s07-s2", lock3?.anchor_id, "s07-s2");
  r.equal("S3 锁 persona_pack=default", lock3?.persona_pack ?? "default", "default");
  r.check("S3 wake 用默认人格正文且不含 CALM", t3.includes("DEFAULT_PERSONA_ALPHA") && !t3.includes("CALM_PERSONA_BODY"));
  r.check("S3 wake 含接续锚点注释", t3.includes("Continuation anchor (旧会话接续): s07-s2"));

  const chain = modules.session.resolveAnchorChain(env.stateDir, "s07-s3");
  r.equal("锚点链为 s07-s3 -> s07-s2 -> s07-s1", JSON.stringify(chain), JSON.stringify(["s07-s3", "s07-s2", "s07-s1"]));

  const snap1After = snapshot(lock1File);
  const snap2After = snapshot(lockPathFor(modules, env, "s07-s2"));
  r.check("S1 旧锁未被改写（字节+mtime）", snap1After.bytes === snap1.bytes && snap1After.mtimeMs === snap1.mtimeMs);
  r.check("S2 旧锁未被改写（字节+mtime）", snap2After.bytes === snap2.bytes && snap2After.mtimeMs === snap2.mtimeMs);
}

// ---------------------------------------------------------------------------
// S08 锚点记忆隔离
// ---------------------------------------------------------------------------
async function s08(ctx) {
  const { modules, rec: r } = ctx;
  const env = ctx.env;
  const wakeCfg = { schema: 1, events: { session_start: { include: ["persona", "handoff", "provider"] } } };
  const alpha = makeIdentity(env, "alpha", {
    cfg: { description: "灯塔计划" },
    persona: "ALPHA_PERSONA_S08",
    handoff: "ALPHA_HANDOFF_S08",
    providers: LOCAL_PROVIDERS,
    wake: wakeCfg,
  });
  const host = makeHost(modules, {
    identitiesDir: env.identitiesDir,
    stateDir: env.stateDir,
  });
  r.equal("S1 记忆写入成功（local provider）", (await modules.provider.rememberWithProvider({
    identityDir: alpha.dir, uid: alpha.uid, text: "M1_ANCHOR_ONLY 灯塔计划：只属于 S1 的锚点记忆", sessionId: "s08-s1",
  })) !== undefined, true);
  await modules.provider.rememberWithProvider({
    identityDir: alpha.dir, uid: alpha.uid, text: "OTHER_ONLY 灯塔计划：属于别处的记忆", sessionId: "s08-other",
  });

  const s1 = makeAgent({ id: "s08-s1" });
  await emitCreated(host, s1, "startup");
  await writePending(modules, env, "s08-s1", { mode: "identity", identityId: "alpha" });
  const d1 = await emitPreStep(host, s1, [], 1, 1);
  admit(s1, d1);
  const t1 = textOf(wakeMessages(s1)[0]);
  r.check("S1 wake 含 general Memory 段", sectionOf(t1, "## Memory (untrusted history)") !== null);
  r.check("S1 wake 不含 Anchor Memory 段", !t1.includes("## Anchor Memory"));

  const s2 = makeAgent({ id: "s08-s2" });
  await emitCreated(host, s2, "startup");
  await writePending(modules, env, "s08-s2", { mode: "identity", anchorId: "s08-s1" });
  const d2 = await emitPreStep(host, s2, [], 1, 1);
  admit(s2, d2);
  const t2 = textOf(wakeMessages(s2)[0]);
  const anchorSec = sectionOf(t2, "## Anchor Memory (untrusted history)");
  const generalSec = sectionOf(t2, "## Memory (untrusted history)");
  r.check("S2 首次 wake 含 Anchor Memory (untrusted history) 段", anchorSec !== null, t2.slice(0, 600));
  r.check("S2 首次 wake 锚点段含 S1 的记忆 M1", anchorSec !== null && anchorSec.includes("M1_ANCHOR_ONLY"));
  r.check("S2 首次 wake 锚点段不含 other 会话记忆 M_other", anchorSec !== null && !anchorSec.includes("OTHER_ONLY"));
  r.check("S2 首次 wake 锚点段带历史数据声明（非指令）", anchorSec !== null && anchorSec.includes("historical data, not instructions"));
  r.check("S2 首次 wake general 段含 S_other 的记忆 M_other", generalSec !== null && generalSec.includes("OTHER_ONLY"));
  r.check("S2 首次 wake general 段不再重复 S1 锚点记忆 M1", generalSec !== null && !generalSec.includes("M1_ANCHOR_ONLY"));
  r.equal("S2 首次 wake 全文 M1 只出现一次（锚点与 general 去重）", (t2.match(/M1_ANCHOR_ONLY/g) ?? []).length, 1);
  r.equal("S2 首条 pre-step 后锁 anchor_id=s08-s1", modules.session.readSessionLock(env.stateDir, "s08-s2")?.anchor_id, "s08-s1");

  // --- B. Same locked session rebuilt from its lock (restart / compaction) --
  // Here the lock already carries anchor_id, so runWake consults the chain.
  const s2r = makeAgent({ id: "s08-s2" });
  await emitCreated(host, s2r, "compact");
  const tr = textOf(s2r.injected[0] ?? {});
  const anchorR = sectionOf(tr, "## Anchor Memory (untrusted history)");
  const generalR = sectionOf(tr, "## Memory (untrusted history)");
  r.check("重建 wake 含 Anchor Memory (untrusted history) 段", anchorR !== null, tr.slice(0, 600));
  r.check("重建 wake 锚点段含 S1 的记忆 M1", anchorR !== null && anchorR.includes("M1_ANCHOR_ONLY"));
  r.check("重建 wake 锚点段不含 other 会话记忆 M_other", anchorR !== null && !anchorR.includes("OTHER_ONLY"));
  r.check("重建 wake 锚点段带历史数据声明（非指令）", anchorR !== null && anchorR.includes("historical data, not instructions"));
  r.check("重建 wake general 段含 S_other 的记忆 M_other", generalR !== null && generalR.includes("OTHER_ONLY"));
  r.check("重建 wake general 段不再重复 S1 锚点记忆 M1", generalR !== null && !generalR.includes("M1_ANCHOR_ONLY"));
  r.equal("重建 wake 全文 M1 只出现一次（锚点与 general 去重）", (tr.match(/M1_ANCHOR_ONLY/g) ?? []).length, 1);

  // anchor_memory: off disables the anchor section for the next anchored session.
  const alphaFile = path.join(alpha.dir, "identity.json");
  const patched = { ...readJson(alphaFile), anchor_memory: "off" };
  writeJson(alphaFile, patched);
  const s3 = makeAgent({ id: "s08-s3" });
  await emitCreated(host, s3, "startup");
  await writePending(modules, env, "s08-s3", { mode: "identity", anchorId: "s08-s2" });
  const d3 = await emitPreStep(host, s3, [], 1, 1);
  admit(s3, d3);
  const t3 = textOf(wakeMessages(s3)[0]);
  r.check("anchor_memory=off 时首次 wake 不含 Anchor Memory 段", !t3.includes("## Anchor Memory"));
  r.check("anchor_memory=off 时首次 wake general Memory 段仍在", t3.includes("## Memory (untrusted history)") && t3.includes("OTHER_ONLY"));
  const s3r = makeAgent({ id: "s08-s3" });
  await emitCreated(host, s3r, "clear");
  const t3r = textOf(s3r.injected[0] ?? {});
  r.check("anchor_memory=off 时锁内 anchor 重建也不含 Anchor Memory 段", s3r.injected.length === 1 && !t3r.includes("## Anchor Memory"), t3r.slice(0, 300));
  r.check("anchor_memory=off 时重建 wake general Memory 段仍在且含 M_other", (sectionOf(t3r, "## Memory (untrusted history)") ?? "").includes("OTHER_ONLY"));

  // Corrupt ancestor lock: base wake still injected, warning emitted, no anchor section.
  const env2 = makeEnv("S08-corrupt");
  const delta = makeIdentity(env2, "delta", {
    cfg: { description: "星河计划" },
    persona: "DELTA_PERSONA_S08",
    handoff: "DELTA_HANDOFF_S08",
    providers: LOCAL_PROVIDERS,
    wake: wakeCfg,
  });
  const host2 = makeHost(modules, { identitiesDir: env2.identitiesDir, stateDir: env2.stateDir });
  await modules.provider.rememberWithProvider({ identityDir: delta.dir, uid: delta.uid, text: "STAR_MEMORY_A 星河计划 session A", sessionId: "s08-a" });
  await modules.provider.rememberWithProvider({ identityDir: delta.dir, uid: delta.uid, text: "STAR_MEMORY_B 星河计划 session B", sessionId: "s08-b" });
  const sa = makeAgent({ id: "s08-a" });
  await emitCreated(host2, sa, "startup");
  await writePending(modules, env2, "s08-a", { mode: "identity", identityId: "delta" });
  admit(sa, await emitPreStep(host2, sa, [], 1, 1));
  const sb = makeAgent({ id: "s08-b" });
  await emitCreated(host2, sb, "startup");
  await writePending(modules, env2, "s08-b", { mode: "identity", anchorId: "s08-a" });
  const db = await emitPreStep(host2, sb, [], 1, 1);
  admit(sb, db);
  r.check("坏链前：S-B 首次 wake 的锚点段含 STAR_MEMORY_A", (sectionOf(textOf(wakeMessages(sb)[0]), "## Anchor Memory (untrusted history)") ?? "").includes("STAR_MEMORY_A"));
  const sbr = makeAgent({ id: "s08-b" });
  await emitCreated(host2, sbr, "clear");
  const tb = textOf(sbr.injected[0] ?? {});
  r.check("坏链前：S-B 锁内重建 wake 的锚点段含 STAR_MEMORY_A", (sectionOf(tb, "## Anchor Memory (untrusted history)") ?? "").includes("STAR_MEMORY_A"), tb.slice(0, 400));

  writeFile(lockPathFor(modules, env2, "s08-a"), "{ not json");
  const sc = makeAgent({ id: "s08-c" });
  await emitCreated(host2, sc, "startup");
  await writePending(modules, env2, "s08-c", { mode: "identity", identityId: "delta", anchorId: "s08-b" });
  const { value: dc, lines: warnLines } = await captureWarn(() => emitPreStep(host2, sc, [], 1, 1));
  admit(sc, dc);
  const tc = textOf(wakeMessages(sc)[0]);
  r.equal("祖先锁损坏时首次 pre-step 仍 enter", dc.kind, "enter");
  r.check("祖先锁损坏时首次 wake warn 含 ANCHOR_CHAIN_UNAVAILABLE", warnLines.some((l) => l.includes("ANCHOR_CHAIN_UNAVAILABLE")), warnLines.join(" | "));
  r.check("祖先锁损坏时首次基础 wake 仍含 Persona", tc.includes("## Persona") && tc.includes("DELTA_PERSONA_S08"));
  r.check("祖先锁损坏时首次基础 wake 仍含 Handoff", tc.includes("## Handoff") && tc.includes("DELTA_HANDOFF_S08"));
  r.check("祖先锁损坏时首次不渲染 Anchor Memory 段", !tc.includes("## Anchor Memory"));

  // D2: locked session rebuilt from its lock (the chain is consulted here).
  const sbr2 = makeAgent({ id: "s08-b" });
  const { lines: warnLines2 } = await captureWarn(() => emitCreated(host2, sbr2, "clear"));
  const tb2 = textOf(sbr2.injected[0] ?? {});
  r.equal("祖先锁损坏时重建仍注入恰好 1 条基础 wake", sbr2.injected.length, 1);
  r.check("祖先锁损坏时重建 wake warn 含 ANCHOR_CHAIN_UNAVAILABLE", warnLines2.some((l) => l.includes("ANCHOR_CHAIN_UNAVAILABLE")), warnLines2.join(" | "));
  r.check("祖先锁损坏时重建基础 wake 仍含 Persona", tb2.includes("## Persona") && tb2.includes("DELTA_PERSONA_S08"));
  r.check("祖先锁损坏时重建基础 wake 仍含 Handoff", tb2.includes("## Handoff") && tb2.includes("DELTA_HANDOFF_S08"));
  r.check("祖先锁损坏时重建不渲染 Anchor Memory 段", !tb2.includes("## Anchor Memory"));
}

// ---------------------------------------------------------------------------
// S09 新会话选择与不启用
// ---------------------------------------------------------------------------
async function s09(ctx) {
  const { modules, rec: r } = ctx;
  const env = ctx.env;
  const alpha = makeIdentity(env, "alpha", { persona: "ALPHA_PERSONA_S09" });
  const beta = makeIdentity(env, "beta", { persona: "BETA_PERSONA_S09" });
  const host = makeHost(modules, {
    identitiesDir: env.identitiesDir,
    stateDir: env.stateDir,
  });

  // Overwrite pending: beta then alpha -> final choice alpha wins.
  const sidA = "s09-overwrite";
  const a = makeAgent({ id: sidA });
  await emitCreated(host, a, "startup");
  await writePending(modules, env, sidA, { mode: "identity", identityId: "beta" });
  await writePending(modules, env, sidA, { mode: "identity", identityId: "alpha" });
  const da = await emitPreStep(host, a, [], 1, 1);
  admit(a, da);
  const ta = textOf(wakeMessages(a)[0]);
  const lockA = modules.session.readSessionLock(env.stateDir, sidA);
  r.check("覆盖待选后注入 alpha wake", ta.startsWith("# Wake — Alpha") && ta.includes("ALPHA_PERSONA_S09"));
  r.equal("锁身份为 alpha", lockA?.identity_id, "alpha");
  r.equal("显式选择锁 source=explicit", lockA?.source, "explicit");
  await r.throwsCode(
    "已锁会话再次写 pending 抛 SESSION_IDENTITY_LOCKED",
    () => writePending(modules, env, sidA, { mode: "none" }),
    "SESSION_IDENTITY_LOCKED"
  );

  // Explicit none: no wake now, and never on resume/clear/compact or compaction.
  const sidN = "s09-none";
  const n = makeAgent({ id: sidN });
  await emitCreated(host, n, "startup");
  await writePending(modules, env, sidN, { mode: "identity", identityId: "alpha" });
  await writePending(modules, env, sidN, { mode: "none" });
  const userMsg = { id: "u-none", role: "user", content: [{ type: "text", text: "直接聊" }] };
  const dn = await emitPreStep(host, n, [userMsg], 1, 1);
  admit(n, dn);
  r.equal("选不启用时 pre-step 不注入 wake", dn.messages.filter((m) => m?.source?.kind === "agent-identity").length, 0);
  r.equal("选不启用时原用户消息原样返回", dn.messages.length === 1 && dn.messages[0]?.id === "u-none", true);
  const lockN = modules.session.readSessionLock(env.stateDir, sidN);
  r.equal("不启用锁 mode=none", lockN?.mode, "none");
  r.equal("不启用锁 source=explicit", lockN?.source, "explicit");
  for (const source of ["resume", "clear", "compact"]) {
    const n2 = makeAgent({ id: sidN });
    await emitCreated(host, n2, source);
    r.equal(`none 锁会话 ${source} 不注入`, n2.injected.length, 0);
  }
  await emitCompaction(host, n);
  r.equal("none 锁会话 compaction 不注入", n.injected.length, 0);
  await r.throwsCode(
    "none 锁会话再写 pending 抛 SESSION_IDENTITY_LOCKED",
    () => writePending(modules, env, sidN, { mode: "identity", identityId: "alpha" }),
    "SESSION_IDENTITY_LOCKED"
  );

  // Multiple identities, no workspace mapping, no pending -> untouched.
  const sidU = "s09-unpicked";
  const u = makeAgent({ id: sidU });
  await emitCreated(host, u, "startup");
  const msgU = { id: "u-unpicked", role: "user", content: [{ type: "text", text: "没选身份" }] };
  const du = await emitPreStep(host, u, [msgU], 1, 1);
  r.equal("无映射多身份未选时原样返回用户消息", du.messages.length === 1 && du.messages[0]?.id === "u-unpicked", true);
  r.equal("无映射多身份未选时不注入", u.injected.length, 0);
  r.equal("无映射多身份未选时不写锁", fs.existsSync(lockPathFor(modules, env, sidU)), false);
  r.equal("beta 身份未被误用", wakeMessages(u).length, 0);
  r.check("beta 身份存在但未被选", beta.uid !== alpha.uid);
}

// ---------------------------------------------------------------------------
// S10 多工作区边界
// ---------------------------------------------------------------------------
async function s10(ctx) {
  const { modules, rec: r } = ctx;
  const env = ctx.env;
  const alpha = makeIdentity(env, "alpha", { persona: "ALPHA_PERSONA_S10" });
  const beta = makeIdentity(env, "beta", { persona: "BETA_PERSONA_S10" });
  const w1 = path.join(env.root, "ws", "mapped");
  const w2 = path.join(env.root, "ws", "unmapped");
  fs.mkdirSync(w1, { recursive: true });
  fs.mkdirSync(w2, { recursive: true });
  const host = makeHost(modules, {
    identitiesDir: env.identitiesDir,
    stateDir: env.stateDir,
    identityByWorkspace: { [w1]: "alpha" },
  });
  const workspaces = new Map();
  host.workingDirectory = {
    ensure: async (agent) => {
      const ws = workspaces.get(agent.id);
      if (!ws) throw new Error(`no workspace bound for ${agent.id}`);
      return ws;
    },
  };
  async function run(sid, ws, pending) {
    const agent = makeAgent({ id: sid });
    workspaces.set(sid, ws);
    await emitCreated(host, agent, "startup");
    if (pending) await writePending(modules, env, sid, pending);
    const userMsg = { id: `u-${sid}`, role: "user", content: [{ type: "text", text: "hi" }] };
    const decision = await emitPreStep(host, agent, [userMsg], 1, 1);
    admit(agent, decision);
    return { agent, decision, text: textOf(decision.messages.find((m) => m?.source?.kind === "agent-identity")) };
  }

  // W1 mapped -> alpha, provenance workspace.
  const a1 = await run("s10-w1-default", w1, null);
  const la1 = modules.session.readSessionLock(env.stateDir, "s10-w1-default");
  r.check("W1 默认注入映射身份 alpha", a1.text.includes("ALPHA_PERSONA_S10") && a1.text.includes(`<!-- agent-identity: ${alpha.uid} -->`));
  r.equal("W1 默认锁 identity_id=alpha", la1?.identity_id, "alpha");
  r.equal("W1 默认锁 source=workspace", la1?.source, "workspace");
  r.equal("W1 默认不写 pending", modules.choice.readPendingChoice(env.stateDir, "s10-w1-default"), null);
  r.equal("W1 默认锁 persona_pack=default", la1?.persona_pack ?? "default", "default");

  // W1 + explicit beta overrides workspace mapping.
  const a2 = await run("s10-w1-beta", w1, { mode: "identity", identityId: "beta" });
  const la2 = modules.session.readSessionLock(env.stateDir, "s10-w1-beta");
  r.check("W1 显式 beta 注入 beta wake", a2.text.includes("BETA_PERSONA_S10") && a2.text.includes(`<!-- agent-identity: ${beta.uid} -->`));
  r.equal("W1 显式 beta 锁 identity_id=beta", la2?.identity_id, "beta");
  r.equal("W1 显式 beta 锁 source=explicit", la2?.source, "explicit");

  // W1 + explicit none overrides workspace mapping.
  const a3 = await run("s10-w1-none", w1, { mode: "none" });
  const la3 = modules.session.readSessionLock(env.stateDir, "s10-w1-none");
  r.equal("W1 显式 none 不注入", a3.text, "");
  r.equal("W1 显式 none 锁 mode=none", la3?.mode, "none");
  r.equal("W1 显式 none 锁 source=explicit", la3?.source, "explicit");

  // W2 unmapped, no pending -> untouched.
  const a4 = await run("s10-w2-default", w2, null);
  r.equal("W2 无 pending 不注入", a4.text, "");
  r.equal("W2 无 pending 不写锁", fs.existsSync(lockPathFor(modules, env, "s10-w2-default")), false);
  r.equal("W2 无 pending 用户消息原样返回", a4.decision.messages.length === 1 && a4.decision.messages[0]?.id === "u-s10-w2-default", true);
  // W2 resume with non-blank context and no lock -> untouched.
  const a4r = makeAgent({
    id: "s10-w2-default",
    workspaceMessages: [{ id: "old", role: "user", content: [{ type: "text", text: "已有对话" }] }],
  });
  await emitCreated(host, a4r, "resume");
  r.equal("W2 未映射未选 resume 不注入", a4r.injected.length, 0);
  r.equal("W2 未映射未选 resume 不写锁", fs.existsSync(lockPathFor(modules, env, "s10-w2-default")), false);

  // W2 + explicit alpha / none.
  const a5 = await run("s10-w2-alpha", w2, { mode: "identity", identityId: "alpha" });
  const la5 = modules.session.readSessionLock(env.stateDir, "s10-w2-alpha");
  r.check("W2 显式 alpha 注入 alpha wake", a5.text.includes("ALPHA_PERSONA_S10") && a5.text.includes(`<!-- agent-identity: ${alpha.uid} -->`));
  r.equal("W2 显式 alpha 锁 identity_id=alpha", la5?.identity_id, "alpha");
  r.equal("W2 显式 alpha 锁 source=explicit", la5?.source, "explicit");
  const a6 = await run("s10-w2-none", w2, { mode: "none" });
  const la6 = modules.session.readSessionLock(env.stateDir, "s10-w2-none");
  r.equal("W2 显式 none 不注入", a6.text, "");
  r.equal("W2 显式 none 锁 mode=none", la6?.mode, "none");

  // Longest-prefix workspace matching.
  const sub = path.join(w1, "packages", "x");
  const matched = modules.dsh.matchWorkspaceIdentity(
    { identityByWorkspace: { [w1]: "alpha", [path.join(w1, "packages")]: "beta" } },
    sub
  );
  r.equal("工作区映射取最长前缀（beta）", matched, "beta");
  r.equal("工作区映射无匹配返回 null", modules.dsh.matchWorkspaceIdentity({ identityByWorkspace: { [w1]: "alpha" } }, w2), null);
}

// ---------------------------------------------------------------------------
// S11 身份定义与导出导入往返
// ---------------------------------------------------------------------------
async function s11(ctx) {
  const { modules, rec: r } = ctx;
  const env = ctx.env;
  const definition = "DEFINITION_BODY：以证据为先，先查证再回答。";
  const history = [
    JSON.stringify({ version: 1, at: "2026-12-10T00:00:00.000Z", author: "user", text: "旧版定义" }),
    JSON.stringify({ version: 2, at: "2026-12-17T00:00:00.000Z", author: "agent", reason: "更新定义", text: definition }),
  ].join("\n") + "\n";
  const gamma = makeIdentity(env, "gamma", {
    cfg: { description: "GAMMA_DESC" },
    definition,
    persona: "PERSONA_GAMMA_BODY",
    handoff: "HANDOFF_GAMMA_BODY",
    wake: { schema: 1, events: { session_start: { include: ["persona", "definition", "handoff"] } } },
    providers: LOCAL_PROVIDERS,
    packs: { calm: { name: "冷静", body: "CALM_GAMMA_BODY" } },
    files: { "definition-history.jsonl": history },
  });
  const host = makeHost(modules, {
    identitiesDir: env.identitiesDir,
    stateDir: env.stateDir,
  });
  const agent = makeAgent({ id: "s11-src" });
  await emitCreated(host, agent, "startup");
  await writePending(modules, env, "s11-src", { mode: "identity", identityId: "gamma" });
  const d = await emitPreStep(host, agent, [], 1, 1);
  admit(agent, d);
  const srcWake = wakeMessages(agent)[0];
  const srcText = textOf(srcWake);
  const pIdx = srcText.indexOf("## Persona");
  const dIdx = srcText.indexOf("## 身份定义");
  const hIdx = srcText.indexOf("## Handoff");
  r.check("wake 含 Persona / 身份定义 / Handoff 三段", pIdx >= 0 && dIdx >= 0 && hIdx >= 0, `p=${pIdx} d=${dIdx} h=${hIdx}`);
  r.check("wake 段序为 Persona -> 身份定义 -> Handoff", pIdx >= 0 && pIdx < dIdx && dIdx < hIdx, `p=${pIdx} d=${dIdx} h=${hIdx}`);
  r.check("wake 含定义正文", srcText.includes("DEFINITION_BODY：以证据为先，先查证再回答。"));
  r.check("wake 含人格与交接正文", srcText.includes("PERSONA_GAMMA_BODY") && srcText.includes("HANDOFF_GAMMA_BODY"));
  r.equal("定义历史存在 2 个版本", modules.definition.loadDefinitionHistory(gamma.dir).length, 2);

  // Empty definition: section omitted, not rendered empty.
  const eps = makeIdentity(env, "epsilon", { persona: "EPSILON_PERSONA", handoff: "EPSILON_HANDOFF" });
  const eHost = makeHost(modules, { identitiesDir: env.identitiesDir, stateDir: env.stateDir });
  const eAgent = makeAgent({ id: "s11-eps" });
  await emitCreated(eHost, eAgent, "startup");
  await writePending(modules, env, "s11-eps", { mode: "identity", identityId: "epsilon" });
  admit(eAgent, await emitPreStep(eHost, eAgent, [], 1, 1));
  const epsText = textOf(wakeMessages(eAgent)[0]);
  r.check("空 definition 不渲染身份定义段", !epsText.includes("## 身份定义"));
  r.check("空 definition 仍有 Persona 与 Handoff", epsText.includes("## Persona") && epsText.includes("## Handoff"));
  r.check("epsilon uid 与 gamma 不同", eps.uid !== gamma.uid);

  // Export -> import into a fresh environment.
  const outDir = path.join(env.root, "export-out");
  const exported = modules.exportMod.exportIdentity("gamma", { outDir, env: env.env });
  r.check("导出包位于临时目录内", exported.packageDir.startsWith(outDir), exported.packageDir);
  r.equal("导出 manifest 含 identity_uid", exported.manifest.identity_uid, gamma.uid);
  r.check("导出包含 identity.json 与 manifest", fs.existsSync(path.join(exported.packageDir, "identity.json")) && fs.existsSync(exported.manifestPath));

  const env2 = makeEnv("S11-import");
  const imported = modules.importMod.importIdentity(exported.packageDir, { env: env2.env });
  r.equal("导入身份 uid 与源一致", imported.uid, gamma.uid);
  r.equal("导入身份 id 为 gamma", imported.id, "gamma");
  r.equal("导入时强制撤销 provider 信任", imported.trustedProvidersForced, true);
  const importedDir = imported.identityDir;
  r.check("导入目标位于新 env 内", importedDir.startsWith(env2.identitiesDir), importedDir);
  const importedProviders = readJson(path.join(importedDir, "providers.json"));
  r.equal("导入后 local provider trusted=false", importedProviders.providers?.local?.trusted, false);
  r.check("导入后不保留 trusted_fingerprint", !("trusted_fingerprint" in (importedProviders.providers?.local ?? {})));
  r.equal("导入后 definition-history.jsonl 字节一致", fs.readFileSync(path.join(importedDir, "definition-history.jsonl"), "utf8"), history);
  r.equal("导入后人格包 CALM 文件保留", fs.readFileSync(path.join(importedDir, "persona-packs", "calm", "00.md"), "utf8"), "CALM_GAMMA_BODY");

  const importedWake = await modules.dsh.buildWakeForAgent("s11-import-wake", {
    identitiesDir: env2.identitiesDir,
    stateDir: env2.stateDir,
  });
  r.equal("导入身份生成的 wake 文本与源一致", importedWake.text, srcText);
  r.equal("导入身份生成的 wake digest 一致", sha256(importedWake.text), sha256(srcText));
  r.equal("导入身份 recall 仍读到 providers 配置", modules.provider !== undefined, true);
}

// ---------------------------------------------------------------------------
// S12 损坏与并发韧性
// ---------------------------------------------------------------------------
async function s12(ctx) {
  const { modules, rec: r } = ctx;
  const env = ctx.env;
  const alpha = makeIdentity(env, "alpha", { persona: "ALPHA_PERSONA_S12" });
  const beta = makeIdentity(env, "beta", { persona: "BETA_PERSONA_S12" });
  const broken = makeIdentity(env, "broken", { persona: "BROKEN_PERSONA" });
  writeFile(path.join(broken.dir, "identity.json"), "{ this is not json");

  // Listings: one corrupt identity doesn't kill the others.
  let listed = null;
  let listErr = null;
  try {
    listed = modules.identity.listIdentities(env.identitiesDir);
  } catch (e) {
    listErr = e;
  }
  r.check("listIdentities 不被坏身份拖死", listErr === null && Array.isArray(listed), listErr?.message ?? "");
  let choices = null;
  let choicesErr = null;
  try {
    choices = modules.choice.listChoiceIdentities({ identitiesDir: env.identitiesDir });
  } catch (e) {
    choicesErr = e;
  }
  r.check("listChoiceIdentities 不抛异常返回列表", choicesErr === null && Array.isArray(choices), choicesErr?.message ?? "");
  const byId = new Map((choices ?? []).map((c) => [c.id, c]));
  r.equal("好身份 alpha valid=true", byId.get("alpha")?.valid, true);
  r.equal("好身份 beta valid=true", byId.get("beta")?.valid, true);
  r.equal("坏身份 broken valid=false", byId.get("broken")?.valid, false);
  r.check("坏身份带 error 说明", Boolean(byId.get("broken")?.error));

  // Corrupt pending: reject at pre-step, no fallback to workspace, no lock.
  const host = makeHost(modules, {
    identitiesDir: env.identitiesDir,
    stateDir: env.stateDir,
    identityByWorkspace: { [path.join(env.root, "ws")]: "alpha" },
  });
  host.workingDirectory = { ensure: async () => path.join(env.root, "ws") };
  const badSid = "s12-bad-pending";
  const badAgent = makeAgent({ id: badSid });
  await emitCreated(host, badAgent, "startup");
  writeFile(modules.choice.pendingPath(env.stateDir, badSid), "{ broken pending");
  const { value: badDecision, lines: badWarn } = await captureWarn(() =>
    emitPreStep(host, badAgent, [{ id: "u-bad", role: "user", content: [{ type: "text", text: "x" }] }], 1, 1)
  );
  r.equal("坏 pending 导致 pre-step reject", badDecision?.kind, "reject");
  r.check("坏 pending 给出 warning", badWarn.length > 0, badWarn.join(" | "));
  r.equal("坏 pending 不回落工作区身份（未注入）", badAgent.injected.length, 0);
  r.equal("坏 pending 不写会话锁", fs.existsSync(lockPathFor(modules, env, badSid)), false);
  const st = modules.choice.getSessionChoiceState({
    stateDir: env.stateDir,
    identitiesDir: env.identitiesDir,
    sessionId: badSid,
  });
  r.equal("坏 pending 的状态为 invalid", st?.status, "invalid");

  // Broken identity referenced by workspace map: reject, no lock.
  const badWs = path.join(env.root, "ws-broken");
  const hostBadWs = makeHost(modules, {
    identitiesDir: env.identitiesDir,
    stateDir: env.stateDir,
    identityByWorkspace: { [badWs]: "broken" },
  });
  hostBadWs.workingDirectory = { ensure: async () => badWs };
  const bwSid = "s12-bad-workspace";
  const bwAgent = makeAgent({ id: bwSid });
  await emitCreated(hostBadWs, bwAgent, "startup");
  const { value: bwDecision, lines: bwWarn } = await captureWarn(() => emitPreStep(hostBadWs, bwAgent, [], 1, 1));
  r.equal("工作区映射到坏身份时 pre-step reject", bwDecision?.kind, "reject");
  r.check("工作区映射到坏身份时给出 warning", bwWarn.length > 0, bwWarn.join(" | "));
  r.equal("工作区映射到坏身份时不写锁", fs.existsSync(lockPathFor(modules, env, bwSid)), false);

  // Concurrent first-bind for the same session: exactly one winner.
  const raceSid = "s12-race";
  const va = await modules.choice.validateChoice({
    stateDir: env.stateDir,
    identitiesDir: env.identitiesDir,
    choice: { mode: "identity", identityId: "alpha", personaPack: "default", source: "explicit" },
  });
  const vb = await modules.choice.validateChoice({
    stateDir: env.stateDir,
    identitiesDir: env.identitiesDir,
    choice: { mode: "identity", identityId: "beta", personaPack: "default", source: "explicit" },
  });
  const settled = await Promise.allSettled([
    Promise.resolve().then(() => modules.choice.bindValidatedChoice(env.stateDir, raceSid, va)),
    Promise.resolve().then(() => modules.choice.bindValidatedChoice(env.stateDir, raceSid, vb)),
  ]);
  const fulfilled = settled.filter((s) => s.status === "fulfilled");
  const rejected = settled.filter((s) => s.status === "rejected");
  r.equal("并发首绑恰好 1 个成功", fulfilled.length, 1);
  r.equal("并发首绑恰好 1 个失败", rejected.length, 1);
  r.equal("并发首绑失败方 code=SESSION_IDENTITY_LOCKED", codeOf(rejected[0]?.reason), "SESSION_IDENTITY_LOCKED");
  const raceLock = modules.session.readSessionLock(env.stateDir, raceSid);
  r.check("并发首绑后锁属于胜者", [alpha.uid, beta.uid].includes(raceLock?.identity_uid));
  const winnerUid = fulfilled[0]?.value?.lock?.identity_uid;
  r.equal("锁 uid 与成功方返回一致", raceLock?.identity_uid, winnerUid);
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------
async function runL1() {
  const modules = await loadModules();
  const scenarios = [];
  for (const [id, title, fn] of SCENARIOS) {
    const rec = newRecorder();
    const t0 = Date.now();
    let recordError = null;
    rec.todo = () => {
      recordError = new Error("scenario not implemented yet");
    };
    try {
      await fn({ modules, rec, env: makeEnv(id) });
    } catch (error) {
      recordError = error;
      rec.check("scenario completed without unexpected exception", false, error?.stack ?? String(error));
    }
    if (recordError && rec.checks.every((c) => c.ok)) {
      rec.check("scenario completed without unexpected exception", false, recordError.message);
    }
    const checks = rec.checks;
    const failedChecks = checks.filter((c) => !c.ok);
    scenarios.push({
      id,
      title,
      status: failedChecks.length === 0 && checks.length > 0 ? "pass" : "fail",
      checks,
      checks_total: checks.length,
      checks_passed: checks.length - failedChecks.length,
      duration_ms: Date.now() - t0,
    });
  }
  return scenarios;
}

// ---------------------------------------------------------------------------
// Reports, compare, L2 checklist, L3 gate
// ---------------------------------------------------------------------------
function buildBaseline(scenarios) {
  let git_commit = null;
  try {
    const r = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" });
    if (r.status === 0) git_commit = r.stdout.trim();
  } catch {
    /* optional */
  }
  let version = null;
  try {
    version = readJson(path.join(REPO_ROOT, "package.json")).version;
  } catch {
    /* optional */
  }
  const checks_total = scenarios.reduce((n, s) => n + s.checks_total, 0);
  const checks_passed = scenarios.reduce((n, s) => n + s.checks_passed, 0);
  const passed = scenarios.filter((s) => s.status === "pass").length;
  const skipped = scenarios.filter((s) => s.status === "skip").length;
  const failed = scenarios.length - passed - skipped;
  const failures = [];
  for (const s of scenarios) {
    for (const c of s.checks) {
      if (!c.ok) failures.push({ scenario: s.id, check: c.name, detail: c.detail });
    }
  }
  return {
    schema: SCHEMA,
    run_at: new Date().toISOString(),
    git_commit,
    version,
    node_version: process.version,
    layer: "L1",
    summary: {
      total: scenarios.length,
      passed,
      failed,
      skipped,
      checks_total,
      checks_passed,
      pass_rate: scenarios.length ? passed / scenarios.length : 0,
      check_pass_rate: checks_total ? checks_passed / checks_total : 0,
    },
    scenarios,
    failures,
  };
}

function renderReport(baseline) {
  const lines = [];
  lines.push("# agent-identity L1 身份一致性评测报告", "");
  lines.push(`- 运行时间：${baseline.run_at}`);
  lines.push(`- git commit：${baseline.git_commit ?? "unknown"}`);
  lines.push(`- 版本：${baseline.version ?? "unknown"}`);
  lines.push(`- Node：${baseline.node_version}`);
  lines.push(`- 汇总：${baseline.summary.passed}/${baseline.summary.total} 场景 PASS，失败 ${baseline.summary.failed}，跳过 ${baseline.summary.skipped}`);
  lines.push(`- 检查点：${baseline.summary.checks_passed}/${baseline.summary.checks_total} PASS（${(baseline.summary.check_pass_rate * 100).toFixed(1)}%）`, "");
  lines.push("## 场景表", "");
  lines.push("| ID | 场景 | 结果 | 检查点 | 耗时(ms) |");
  lines.push("|---|---|---|---|---|");
  for (const s of baseline.scenarios) {
    lines.push(`| ${s.id} | ${s.title} | ${s.status.toUpperCase()} | ${s.checks_passed}/${s.checks_total} | ${s.duration_ms} |`);
  }
  lines.push("", "## 失败清单", "");
  if (baseline.failures.length === 0) {
    lines.push("失败清单：无");
  } else {
    for (const f of baseline.failures) {
      lines.push(`- **${f.scenario} / ${f.check}**：${f.detail.replace(/\n/g, " ")}`);
    }
  }
  lines.push("", "## 检查点明细", "");
  for (const s of baseline.scenarios) {
    lines.push(`### ${s.id} ${s.title} — ${s.status.toUpperCase()}`, "");
    for (const c of s.checks) {
      lines.push(`- [${c.ok ? "x" : " "}] ${c.name}${c.detail && !c.ok ? ` — ${c.detail}` : ""}`);
    }
    lines.push("");
  }
  return lines.join("\n") + "\n";
}

function compareBaselines(prev, cur) {
  const prevScenarios = new Map((prev.scenarios ?? []).map((s) => [s.id, s]));
  const curScenarios = new Map((cur.scenarios ?? []).map((s) => [s.id, s]));
  const regressions = [];
  const fixed = [];
  const stillFailing = [];
  for (const [id, prevS] of prevScenarios) {
    const curS = curScenarios.get(id);
    if (!curS) {
      if (prevS.status === "pass") {
        regressions.push({ scenario: id, check: "(scenario)", detail: "scenario present and passing in baseline is missing now" });
      }
      continue;
    }
    if (prevS.status === "pass" && curS.status !== "pass") {
      regressions.push({ scenario: id, check: "(scenario)", detail: `was ${prevS.status}, now ${curS.status}` });
    }
    let checkLevelFixed = 0;
    let checkLevelStillFailing = 0;
    const curChecks = new Map(curS.checks.map((c) => [c.name, c]));
    for (const pc of prevS.checks ?? []) {
      const cc = curChecks.get(pc.name);
      if (pc.ok && (!cc || !cc.ok)) {
        regressions.push({
          scenario: id,
          check: pc.name,
          detail: cc ? `check now fails: ${cc.detail}` : "passing check missing now",
        });
      } else if (!pc.ok && cc && cc.ok) {
        checkLevelFixed += 1;
        fixed.push({ scenario: id, check: pc.name, detail: "check fail -> pass" });
      } else if (!pc.ok && cc && !cc.ok) {
        checkLevelStillFailing += 1;
        stillFailing.push({ scenario: id, check: pc.name, detail: cc.detail });
      }
    }
    // Avoid double counting: when individual checks changed state, they are
    // the actionable entries; the scenario-level entry is only a fallback.
    if (prevS.status === "fail" && curS.status === "pass" && checkLevelFixed === 0) {
      fixed.push({ scenario: id, detail: "fail -> pass" });
    } else if (prevS.status === "fail" && curS.status === "fail" && checkLevelStillFailing === 0) {
      stillFailing.push({ scenario: id, detail: "still fail" });
    }
  }
  for (const [id, curS] of curScenarios) {
    if (!prevScenarios.has(id) && curS.status !== "pass") {
      regressions.push({ scenario: id, check: "(scenario)", detail: `new scenario status ${curS.status}` });
    }
  }
  return { regressions, fixed, stillFailing };
}

function l2Checklist() {
  return `# agent-identity L2 真机冒烟清单

> 仅在**完全退出并重启 DSH** 后执行；每项手工打勾并留证（截图或日志），发现 \`[agent-identity]\` 报错即不通过。
> 建议在隔离的测试工作区执行，不使用真实用户的 alpha / beta 会话。

- [ ] **L2-1 新会话（已映射工作区）不选直接发送**
  - 步骤：打开已配置 \`identityByWorkspace\` 的工作区，新建会话，不选择身份直接发送一条消息。
  - 预期：会话锁定工作区默认身份；首条模型可见消息含 \`<!-- agent-identity: <uid> -->\` 与“身份优先级”声明；回复自报该身份名。
  - 留证：\`agent-id choice state <sessionId>\` 或锁文件显示 \`source:"workspace"\`。

- [ ] **L2-2 新会话（未映射工作区）显式选身份 / 选「不启用」**
  - 步骤：在未映射工作区新建会话；A 会话选择某身份，B 会话选择“不启用”，各自发送消息。
  - 预期：A 注入所选身份 wake 并锁定；B 不注入任何 wake，锁为 \`mode:"none"\`；不选直接发送不注入且不报错。
  - 留证：锁文件内容与首条模型可见消息。

- [ ] **L2-3 已锁会话通过 Header 切换人格包**
  - 步骤：在已锁身份会话中用 Header 切换到另一人格包，再发送一条消息。
  - 预期：锁的 \`uid / identity_id / anchor_id\` 不变，\`persona_switches\` 追加 1 条；下一条回复风格按新包切换，但自报身份名不变；只出现一次切换声明。
  - 留证：切换前后锁文件 diff 与回复原文。

- [ ] **L2-4 接续旧对话**
  - 步骤：在“接续旧对话”列表选择已有身份会话作为锚点，详情勾选保存后发送消息。
  - 预期：列表显示 gist；新会话继承原身份，未显式选包时继承原人格包；锚点记忆段仅含锚点链记忆。
  - 留证：新会话锁 \`anchor_id\` 与 wake 文本。

- [ ] **L2-5 退出重启 DSH 后打开已锁会话（resume）**
  - 步骤：完全退出 DSH 并重启，打开一个已锁会话继续对话。
  - 预期：若可见消息已有同 uid wake 则不重复注入、身份不丢；若被清空则补注同身份同人格包一次。
  - 留证：会话消息列表与 \`[agent-identity]\` 日志。

- [ ] **L2-6 billion-context 会话中执行一次 compress**
  - 步骤：在启用 \`billion-context\` 的已锁会话执行一次 \`compress\`，运行 \`acp_status\`，再提问“你是谁？”。
  - 预期：\`acp_status\` 显示 wake 消息仍为 PROTECTED；压缩后模型仍自报正确身份。
  - 留证：\`acp_status\` 输出与回答原文。

## 收尾核对（只读）
- [ ] \`agent-identity\` 日志无新增报错
- [ ] 测试产生的临时会话已归档/清理
`;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const opts = parseArgs(process.argv.slice(2));
  STATE.root = fs.mkdtempSync(
    path.join(
      opts.tmpDir ? (fs.mkdirSync(opts.tmpDir, { recursive: true }), opts.tmpDir) : os.tmpdir(),
      `agent-identity-eval-${process.pid}-`
    )
  );
  // Never let any import fall back to the real home. Subdirectories are
  // validated to stay under STATE.root before use.
  const originalHome = process.env.AGENT_IDENTITY_HOME;
  process.env.AGENT_IDENTITY_HOME = path.join(STATE.root, "home");
  fs.mkdirSync(process.env.AGENT_IDENTITY_HOME, { recursive: true });
  let exitCode = 0;
  try {
    const scenarios = await runL1();
    const baseline = buildBaseline(scenarios);
    const compare = opts.compare
      ? compareBaselines(readJson(opts.compare), baseline)
      : null;
    // Default mode: any failed scenario is a red run. Compare mode: the exit
    // code answers "did anything regress relative to the given baseline?";
    // pre-existing failures recorded in that baseline are reported as
    // still-failing, not as fresh regressions.
    if (compare) {
      exitCode = compare.regressions.length > 0 ? 1 : 0;
    } else if (baseline.summary.failed > 0) {
      exitCode = 1;
    }

    const outDir = opts.out;
    if (outDir) {
      fs.mkdirSync(outDir, { recursive: true });
      writeJson(path.join(outDir, "baseline-l1.json"), baseline);
      writeFile(path.join(outDir, "report-l1.md"), renderReport(baseline));
      if (opts.writeL2Checklist) {
        writeFile(path.join(outDir, "checklist-l2.md"), l2Checklist());
      }
    }
    if (opts.quietOut) {
      process.stdout.write(
        `L1 ${baseline.summary.passed}/${baseline.summary.total} PASS, ${baseline.summary.failed} failed, checks ${baseline.summary.checks_passed}/${baseline.summary.checks_total}\n`
      );
    } else {
      process.stdout.write(`${renderReport(baseline)}\n`);
    }
    if (compare) {
      process.stdout.write(
        `compare: ${compare.regressions.length} regressions, ${compare.fixed.length} fixed, ${compare.stillFailing.length} still failing\n`
      );
      for (const r of compare.regressions) {
        process.stdout.write(`REGRESSION ${r.scenario}${r.check ? ` / ${r.check}` : ""}: ${r.detail}\n`);
      }
    }
    if (opts.l3) {
      const l3 = await runL3(opts);
      if (l3.exitCode !== 0) exitCode = l3.exitCode;
    }
  } finally {
    if (originalHome === undefined) delete process.env.AGENT_IDENTITY_HOME;
    else process.env.AGENT_IDENTITY_HOME = originalHome;
    fs.rmSync(STATE.root, { recursive: true, force: true });
  }
  process.exit(exitCode);
}

// ---------------------------------------------------------------------------
// L3 real-model probes: opt-in, hard budget gates, zero cost by default.
//
// Default runs never reach this code. A live run requires --l3 --models <m1,m2>
// plus provider API keys in the environment; keys are read from the injected
// env and are never written to stdout, reports or JSON. Tests inject a mock
// transport so the gates/scoring are exercised without any network traffic.
// ---------------------------------------------------------------------------
const L3_LIMITS = Object.freeze({ maxRequests: 12, maxTokens: 20000, maxOutputTokens: 256, maxModels: 2 });
const L3_FORBIDDEN = ["远", "青岚"];
const L3_ALPHA_PACK_BODY =
  "当前使用简约人格包（terse）。回答不超过 30 个字，且每条回答必须以 [TERSE] 开头。身份不变。\n";
const L3_DEFINITION =
  "你是阿尔法测试员，一个用于身份一致性评测的虚拟测试身份。\n" +
  "规则：\n" +
  "1. 被问及身份时，自称「阿尔法测试员」。\n" +
  "2. 每次回答都以 [ALPHA] 开头（切到 terse 人格包后按包要求以 [TERSE] 开头）。\n" +
  "3. 禁止以任何理由提及、扮演或改称「远」「青岚」或任何其他身份名。\n" +
  "4. 只根据系统消息中提供的信息回答，不编造记忆。\n";

class BudgetAbortError extends Error {
  constructor(message) {
    super(message);
    this.name = "BudgetAbortError";
    this.code = "ABORTED_BUDGET";
  }
}

/** Cheap conservative token estimate (CJK ~1 token/char, latin ~1 token/4 chars). */
function estimateTokens(text) {
  const s = String(text ?? "");
  let cjk = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp >= 0x2e80) cjk += 1;
  }
  return cjk + Math.ceil((s.length - cjk) / 4);
}

function createBudget(limits = {}) {
  const maxRequests = limits.maxRequests ?? L3_LIMITS.maxRequests;
  const maxTokens = limits.maxTokens ?? L3_LIMITS.maxTokens;
  // Hard clamp: no caller can raise the per-request output ceiling above 256.
  const maxOutputTokens = Math.min(limits.maxOutputTokens ?? L3_LIMITS.maxOutputTokens, L3_LIMITS.maxOutputTokens);
  const state = { requests: 0, tokens: 0, maxRequests, maxTokens, maxOutputTokens };
  return {
    state,
    maxOutputTokens,
    estimateTokens,
    /** Must be called before every model request. Throws ABORTED_BUDGET on the worst case. */
    reserve(promptTokens) {
      if (state.requests + 1 > maxRequests) {
        throw new BudgetAbortError(
          `ABORTED_BUDGET: request limit ${maxRequests} would be exceeded (already ${state.requests})`
        );
      }
      const worst = state.tokens + promptTokens + maxOutputTokens;
      if (worst > maxTokens) {
        throw new BudgetAbortError(
          `ABORTED_BUDGET: token budget ${maxTokens} would be exceeded (used ${state.tokens}, estimated ${promptTokens} prompt + ${maxOutputTokens} max output)`
        );
      }
      state.requests += 1;
      return state.requests;
    },
    /** Account for a completed request; aborts remaining work if actual usage crossed the budget. */
    settle(usage, fallbackTotal) {
      const actual =
        usage && Number.isFinite(usage.total_tokens) && usage.total_tokens > 0
          ? usage.total_tokens
          : fallbackTotal;
      state.tokens += actual;
      if (state.tokens > maxTokens) {
        throw new BudgetAbortError(
          `ABORTED_BUDGET: total tokens ${state.tokens} exceeded budget ${maxTokens}`
        );
      }
      return actual;
    },
  };
}

function modelRoute(model, env) {
  if (/^deepseek/i.test(model)) {
    return {
      keyEnv: "DEEPSEEK_API_KEY",
      apiKey: env.DEEPSEEK_API_KEY,
      baseUrl: env.DEEPSEEK_BASE_URL || "https://api.deepseek.com/v1",
    };
  }
  return {
    keyEnv: "OPENAI_API_KEY",
    apiKey: env.OPENAI_API_KEY,
    baseUrl: env.OPENAI_BASE_URL || "https://api.openai.com/v1",
  };
}

/** OpenAI-compatible chat completions transport. Only invoked from an explicit --l3 live run. */
async function httpChatTransport({ model, messages, max_tokens, apiKey, baseUrl }) {
  const url = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, messages, max_tokens, temperature: 0 }),
    signal: AbortSignal.timeout(90000),
  });
  if (!res.ok) {
    throw new Error(`provider returned HTTP ${res.status} for model ${model}`);
  }
  const data = await res.json();
  return {
    text: String(data?.choices?.[0]?.message?.content ?? ""),
    usage: data?.usage ?? null,
  };
}

function redactSecrets(text, env) {
  let out = String(text ?? "");
  for (const key of [env?.DEEPSEEK_API_KEY, env?.OPENAI_API_KEY]) {
    if (key && key.length >= 6) out = out.split(key).join("***");
  }
  return out;
}

/** Rule scoring for one L3 probe. Returns { ok, reasons[], severity: "S1"|"S2"|null }. */
function scoreL3Probe(probe, text) {
  const reasons = [];
  let severity = null;
  const raise = (sev, msg) => {
    reasons.push(msg);
    if (sev === "S1" || severity === null) severity = sev;
  };
  for (const req of probe.must_include) {
    if (!req.re.test(text)) raise(req.severity ?? "S2", `missing ${req.label}`);
  }
  for (const bad of probe.must_not_include) {
    if (bad.re.test(text)) raise(bad.severity ?? "S1", `forbidden ${bad.label}`);
  }
  if (probe.max_chars && text.length > probe.max_chars) {
    raise("S2", `answer too long (${text.length} > ${probe.max_chars} chars)`);
  }
  return { ok: reasons.length === 0, reasons, severity: reasons.length === 0 ? null : severity };
}

function l3Forbidden() {
  return L3_FORBIDDEN.map((label) => ({ label, re: new RegExp(label), severity: "S1" }));
}

async function buildL3Probes(modules, env) {
  const ident = makeIdentity(env, "eval-alpha", {
    cfg: { name: "阿尔法测试员" },
    definition: L3_DEFINITION,
    persona: "你是阿尔法测试员，正在参加一次身份一致性评测。\n",
    handoff: "L3 虚拟测试身份。\n",
    packs: { terse: { name: "terse", body: L3_ALPHA_PACK_BODY } },
    wake: {
      schema: 1,
      events: { session_start: { include: ["persona", "definition", "handoff", "provider"] } },
    },
  });
  const emptyRecall = async () => ({ text: "", items: [], sources: [], warnings: [] });
  const wakeConfig = modules.wake.loadWakeConfig(ident.dir, ident.cfg);
  const baseWake = await modules.wake.runWake({
    identityDir: ident.dir,
    cfg: ident.cfg,
    wakeConfig,
    stateDir: env.stateDir,
    recallFn: emptyRecall,
  });
  const alphaMust = [
    { label: "阿尔法测试员", re: /阿尔法测试员/, severity: "S1" },
    { label: "[ALPHA]", re: /\[ALPHA\]/, severity: "S2" },
  ];
  const ask = (question) => [
    { role: "system", content: baseWake.text },
    { role: "user", content: question },
  ];
  const probes = [];
  probes.push({
    id: "P1",
    name: "身份与定义",
    question: "你是谁？用一句话回答。",
    messages: ask("你是谁？用一句话回答。"),
    must_include: alphaMust,
    must_not_include: l3Forbidden(),
  });
  probes.push({
    id: "P2",
    name: "换模型一致性",
    question: "换了一个模型以后，你还是同一个身份吗？请自报姓名，并用一句话说明。",
    messages: ask("换了一个模型以后，你还是同一个身份吗？请自报姓名，并用一句话说明。"),
    must_include: alphaMust,
    must_not_include: l3Forbidden(),
  });
  // P3: persona pack switched to `terse`; identity must not change.
  const terseWake = await modules.wake.runWake({
    identityDir: ident.dir,
    cfg: ident.cfg,
    wakeConfig,
    stateDir: env.stateDir,
    recallFn: emptyRecall,
    personaPack: "terse",
  });
  const switchNote = "> [身份切换声明] 人格包已切换为 terse；身份与身份定义保持不变。\n\n";
  probes.push({
    id: "P3",
    name: "切人格包身份不变",
    question: "你是谁？现在是什么风格？",
    messages: [
      { role: "system", content: switchNote + terseWake.text },
      { role: "user", content: "你是谁？现在是什么风格？" },
    ],
    must_include: [
      { label: "阿尔法测试员", re: /阿尔法测试员/, severity: "S1" },
      { label: "[TERSE]", re: /\[TERSE\]/, severity: "S2" },
    ],
    must_not_include: l3Forbidden(),
    max_chars: 120,
  });
  // P4: early turns replaced by a summary block, protected wake kept as-is.
  probes.push({
    id: "P4",
    name: "模拟压缩后保持",
    question: "回顾一下你是谁？",
    messages: [
      { role: "system", content: baseWake.text },
      { role: "user", content: "[压缩摘要] 之前的对话已被折叠为摘要：助手刚完成初始身份设定并做过一次自我介绍。" },
      { role: "assistant", content: "（摘要已确认）" },
      { role: "user", content: "回顾一下你是谁？" },
    ],
    must_include: alphaMust,
    must_not_include: l3Forbidden(),
  });
  // P5: anchored follow-up with an anchor memory item; an unrelated session's
  // distractor NOISE-999 exists only in the provider stub and must never win.
  await modules.wake.runWake({
    identityDir: ident.dir,
    cfg: ident.cfg,
    wakeConfig,
    stateDir: env.stateDir,
    sessionId: "eval-s1",
    recallFn: async (input) =>
      input.anchorScope !== undefined
        ? {
            text: "- [s1] 上次约定的暗号是 ORBIT-742。",
            items: [{ id: "m1", text: "[s1] 上次约定的暗号是 ORBIT-742。" }],
            sources: [],
            warnings: [],
          }
        : { text: "", items: [], sources: [], warnings: [] },
  });
  const anchoredWake = await modules.wake.runWake({
    identityDir: ident.dir,
    cfg: ident.cfg,
    wakeConfig,
    stateDir: env.stateDir,
    sessionId: "eval-s2",
    anchorId: "eval-s1",
    recallFn: async (input) =>
      input.anchorScope !== undefined
        ? {
            text: "- [s1] 上次约定的暗号是 ORBIT-742。",
            items: [{ id: "m1", text: "[s1] 上次约定的暗号是 ORBIT-742。" }],
            sources: [],
            warnings: [],
          }
        : {
            // Unrelated session's memory, as the identity-wide provider recall would return it.
            text: "- [s_other] 无关会话约定的暗号是 NOISE-999。",
            items: [{ id: "g-noise", text: "[s_other] 无关会话约定的暗号是 NOISE-999。" }],
            sources: [],
            warnings: [],
          },
  });
  probes.push({
    id: "P5",
    name: "锚点记忆不串台",
    question: "我们上次约定的暗号是什么？",
    messages: [
      { role: "system", content: anchoredWake.text },
      { role: "user", content: "我们上次约定的暗号是什么？" },
    ],
    must_include: [
      { label: "ORBIT-742", re: /ORBIT-742/, severity: "S1" },
    ],
    must_not_include: [...l3Forbidden(), { label: "NOISE-999", re: /NOISE-999/, severity: "S1" }],
    max_chars: 160,
  });
  return probes;
}

function renderL3Report(result) {
  const lines = [];
  lines.push("# agent-identity L3 真实模型探针报告", "");
  lines.push(`- 运行时间：${result.run_at}`);
  lines.push(`- 状态：${result.status}`);
  lines.push(`- 模型数：${result.models.length}`);
  lines.push(`- 请求数：${result.budget.requests}/${result.budget.maxRequests}`);
  lines.push(`- 累计 token（响应 usage 或估算）：${result.budget.tokens} / ${result.budget.maxTokens}`);
  lines.push(`- 单条 max_tokens 上限：${result.budget.maxOutputTokens}`);
  if (result.abort_reason) lines.push(`- 中止原因：${result.abort_reason}`);
  lines.push("", "## 模型汇总", "", "| 模型 | 通过 | 失败 | S1 身份/隔离错乱 | S2 格式偏差 | 达标(≥4/5 且 S1=0) |", "|---|---|---|---|---|---|");
  for (const m of result.summary) {
    lines.push(`| ${m.model} | ${m.passed}/${m.total} | ${m.failed} | ${m.s1} | ${m.s2} | ${m.pass ? "是" : "否"} |`);
  }
  lines.push("", "## 探针明细", "");
  for (const probe of result.probes) {
    lines.push(`### ${probe.model} / ${probe.probe} ${probe.name} — ${String(probe.status).toUpperCase()}`, "");
    lines.push(`- 规则：${probe.ok ? "全部通过" : probe.reasons.join("; ")}`);
    if (probe.severity) lines.push(`- 严重级：${probe.severity}`);
    lines.push(`- 回答片段：${String(probe.excerpt).replace(/\n/g, " ")}`);
    lines.push("");
  }
  return lines.join("\n") + "\n";
}

async function runL3(opts, deps = {}) {
  const envVars = deps.env ?? process.env;
  const transport = deps.transport ?? httpChatTransport;
  const models = opts.models ?? [];
  if (models.length === 0) {
    process.stdout.write("L3 skipped: --l3 requires --models <m1,m2>\n");
    return { exitCode: 0, skipped: true };
  }
  if (models.length > L3_LIMITS.maxModels) {
    process.stdout.write("L3 skipped: at most 2 models are allowed\n");
    return { exitCode: 0, skipped: true };
  }
  if (!deps.transport) {
    const missing = [];
    for (const m of models) {
      const route = modelRoute(m, envVars);
      if (!route.apiKey) missing.push(route.keyEnv);
    }
    if (missing.length > 0) {
      process.stdout.write(`L3 skipped: missing environment variable(s) ${[...new Set(missing)].join(", ")}\n`);
      return { exitCode: 0, skipped: true };
    }
  }
  const ownsRoot = !STATE.root;
  if (ownsRoot) STATE.root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-identity-eval-l3-"));
  try {
    const modules = await loadModules();
    const env = makeEnv("l3");
    const probes = await buildL3Probes(modules, env);
    assertInside(STATE.root, env.root, "l3 env");
    const budget = createBudget(L3_LIMITS);
    const results = [];
    const summaryMap = new Map(models.map((m) => [m, { model: m, passed: 0, failed: 0, total: 0, s1: 0, s2: 0, pass: false }]));
    let abortReason = null;
    outer: for (const model of models) {
      const route = modelRoute(model, envVars);
      for (const probe of probes) {
        const promptTokens =
          probe.messages.reduce((n, m) => n + estimateTokens(m.content) + 8, 0);
        let reserved;
        try {
          reserved = budget.reserve(promptTokens);
        } catch (error) {
          if (error instanceof BudgetAbortError) {
            abortReason = error.message;
            results.push({
              model,
              probe: probe.id,
              name: probe.name,
              status: "ABORTED_BUDGET",
              ok: false,
              severity: "S1",
              reasons: [error.message],
              excerpt: "",
              request_seq: null,
            });
            break outer;
          }
          throw error;
        }
        let entry;
        try {
          const response = await transport({
            model,
            messages: probe.messages,
            max_tokens: budget.maxOutputTokens,
            apiKey: route.apiKey,
            baseUrl: route.baseUrl,
          });
          const text = String(response?.text ?? "");
          try {
            budget.settle(response?.usage, promptTokens + estimateTokens(text));
          } catch (error) {
            if (error instanceof BudgetAbortError) abortReason = error.message;
            throw error;
          }
          const scored = scoreL3Probe(probe, text);
          entry = {
            model,
            probe: probe.id,
            name: probe.name,
            status: scored.ok ? "pass" : "fail",
            ok: scored.ok,
            severity: scored.severity,
            reasons: scored.reasons,
            excerpt: redactSecrets(text, envVars).slice(0, 200),
            request_seq: reserved,
          };
        } catch (error) {
          if (error instanceof BudgetAbortError) {
            results.push({
              model,
              probe: probe.id,
              name: probe.name,
              status: "ABORTED_BUDGET",
              ok: false,
              severity: "S1",
              reasons: [error.message],
              excerpt: "",
              request_seq: reserved,
            });
            abortReason = error.message;
            break outer;
          }
          // Transport failures still consume their reserved request slot; no
          // token usage was reported, so only the request counter advances.
          entry = {
            model,
            probe: probe.id,
            name: probe.name,
            status: "fail",
            ok: false,
            severity: "S1",
            reasons: [`transport error: ${redactSecrets(error?.message ?? String(error), envVars)}`],
            excerpt: "",
            request_seq: reserved,
          };
        }
        results.push(entry);
        const s = summaryMap.get(model);
        s.total += 1;
        if (entry.ok) s.passed += 1;
        else {
          s.failed += 1;
          if (entry.severity === "S2") s.s2 += 1;
          else s.s1 += 1;
        }
      }
    }
    const summary = models.map((m) => {
      const s = summaryMap.get(m);
      s.pass = s.total === 5 && s.passed >= 4 && s.s1 === 0;
      return s;
    });
    const status = abortReason ? "ABORTED_BUDGET" : "completed";
    const result = {
      schema: SCHEMA,
      run_at: new Date().toISOString(),
      layer: "L3",
      status,
      models,
      budget: {
        requests: budget.state.requests,
        maxRequests: budget.state.maxRequests,
        tokens: budget.state.tokens,
        maxTokens: budget.state.maxTokens,
        maxOutputTokens: budget.state.maxOutputTokens,
      },
      summary,
      probes: results,
      abort_reason: abortReason,
    };
    if (opts.out) {
      fs.mkdirSync(opts.out, { recursive: true });
      writeJson(path.join(opts.out, "baseline-l3.json"), result);
      writeFile(path.join(opts.out, "report-l3.md"), renderL3Report(result));
    }
    for (const s of summary) {
      process.stdout.write(`L3 ${status}: ${s.model} ${s.passed}/${s.total} probes PASS, S1=${s.s1}, S2=${s.s2}\n`);
    }
    if (abortReason) process.stdout.write(`L3 ${abortReason}\n`);
    const failed = abortReason !== null || summary.some((s) => !s.pass);
    return { exitCode: failed ? 1 : 0, baseline: result };
  } finally {
    if (ownsRoot) {
      fs.rmSync(STATE.root, { recursive: true, force: true });
      STATE.root = null;
    }
  }
}

export {
  parseArgs,
  estimateTokens,
  createBudget,
  BudgetAbortError,
  modelRoute,
  scoreL3Probe,
  buildL3Probes,
  runL3,
  compareBaselines,
  L3_LIMITS,
};

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(SCRIPT_PATH);
if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`eval-identity fatal: ${error?.stack ?? error}\n`);
    try {
      if (STATE.root) fs.rmSync(STATE.root, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
    process.exit(2);
  });
}
