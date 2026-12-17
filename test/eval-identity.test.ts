import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const SCRIPT = path.join(REPO_ROOT, "scripts", "eval-identity.mjs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "agent-identity-eval-test-"));

after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

function cleanEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.DEEPSEEK_API_KEY;
  delete env.OPENAI_API_KEY;
  delete env.OPENAI_BASE_URL;
  delete env.DEEPSEEK_BASE_URL;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function run(args: string[], extraEnv: Record<string, string | undefined> = {}, timeout = 120_000) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: cleanEnv(extraEnv),
    timeout,
  });
}

type Check = { name: string; ok: boolean; detail: string };
type Scenario = {
  id: string;
  title: string;
  status: string;
  checks: Check[];
  checks_total: number;
  checks_passed: number;
  duration_ms: number;
};
type Baseline = {
  schema: number;
  run_at: string;
  git_commit: string | null;
  version: string | null;
  node_version: string;
  layer: string;
  summary: {
    total: number;
    passed: number;
    failed: number;
    skipped: number;
    checks_total: number;
    checks_passed: number;
    pass_rate: number;
    check_pass_rate: number;
  };
  scenarios: Scenario[];
  failures: { scenario: string; check: string; detail: string }[];
};

const FULL_OUT = path.join(TMP, "out-full");
const FULL_BASELINE = path.join(FULL_OUT, "baseline-l1.json");

test("L1 harness: full run passes S01-S12, writes schema-valid baseline and cleans its temp root", () => {
  const tmpParent = path.join(TMP, "eval-tmp");
  const sentinelHome = path.join(TMP, "sentinel-home");
  fs.mkdirSync(sentinelHome, { recursive: true });
  fs.mkdirSync(tmpParent, { recursive: true });
  const r = run(
    ["--out", FULL_OUT, "--tmp-dir", tmpParent, "--write-l2-checklist", "--quiet-out"],
    { AGENT_IDENTITY_HOME: sentinelHome, HOME: sentinelHome, USERPROFILE: sentinelHome }
  );
  assert.equal(r.status, 0, `stderr:\n${r.stderr}\nstdout:\n${r.stdout}`);
  assert.match(r.stdout, /L1 12\/12 PASS, 0 failed, checks \d+\/\d+/);
  assert.doesNotMatch(r.stdout, /L3/);

  const baseline = JSON.parse(fs.readFileSync(FULL_BASELINE, "utf8")) as Baseline;
  assert.equal(baseline.schema, 1);
  assert.equal(baseline.layer, "L1");
  assert.equal(baseline.version, "1.1.0");
  assert.equal(typeof baseline.run_at, "string");
  assert.ok(!Number.isNaN(Date.parse(baseline.run_at)));
  assert.equal(baseline.summary.total, 12);
  assert.equal(baseline.summary.passed, 12);
  assert.equal(baseline.summary.failed, 0);
  assert.equal(baseline.summary.skipped, 0);
  assert.equal(baseline.summary.pass_rate, 1);
  assert.equal(baseline.summary.check_pass_rate, 1);
  assert.equal(baseline.failures.length, 0);
  assert.ok(baseline.summary.checks_total >= 48, `checks_total=${baseline.summary.checks_total}`);
  assert.equal(baseline.summary.checks_passed, baseline.summary.checks_total);
  assert.deepEqual(
    baseline.scenarios.map((s) => s.id),
    ["S01", "S02", "S03", "S04", "S05", "S06", "S07", "S08", "S09", "S10", "S11", "S12"]
  );
  for (const s of baseline.scenarios) {
    assert.equal(s.status, "pass", `${s.id} status`);
    assert.ok(s.checks_total >= 3, `${s.id} checks_total=${s.checks_total}`);
    assert.equal(s.checks.length, s.checks_total);
    assert.equal(s.checks_passed, s.checks_total);
    assert.ok(s.checks.every((c) => c.ok && typeof c.name === "string" && typeof c.detail === "string"));
    assert.equal(typeof s.duration_ms, "number");
  }

  const report = fs.readFileSync(path.join(FULL_OUT, "report-l1.md"), "utf8");
  assert.match(report, /失败清单：无/);
  assert.match(report, /12\/12/);
  assert.match(report, /## 场景表/);
  for (const id of baseline.scenarios.map((s) => s.id)) assert.match(report, new RegExp(id));

  const checklist = fs.readFileSync(path.join(FULL_OUT, "checklist-l2.md"), "utf8");
  for (let i = 1; i <= 6; i++) assert.match(checklist, new RegExp(`L2-${i}`));
  assert.match(checklist, /acp_status/);
  assert.match(checklist, /收尾核对/);

  // The harness temp root is removed in finally; the sentinel home was never used.
  assert.deepEqual(fs.readdirSync(tmpParent), []);
  assert.deepEqual(fs.readdirSync(sentinelHome), []);
});

test("L1 harness: --compare with an identical baseline reports 0 regressions and exits 0", () => {
  const outDir = path.join(TMP, "out-compare-clean");
  const r = run(["--out", outDir, "--compare", FULL_BASELINE, "--quiet-out"]);
  assert.equal(r.status, 0, `stderr:\n${r.stderr}\nstdout:\n${r.stdout}`);
  assert.match(r.stdout, /L1 12\/12 PASS, 0 failed/);
  assert.match(r.stdout, /compare: 0 regressions, 0 fixed, 0 still failing/);
  const fresh = JSON.parse(fs.readFileSync(path.join(outDir, "baseline-l1.json"), "utf8")) as Baseline;
  assert.equal(fresh.summary.failed, 0);
});

test("L1 harness: --compare detects a baseline check that the current run no longer passes and exits 1", () => {
  const prev = JSON.parse(fs.readFileSync(FULL_BASELINE, "utf8")) as Baseline;
  const mutated = structuredClone(prev);
  const s = mutated.scenarios.find((x) => x.id === "S03")!;
  // The baseline expects one more passing check than today's run produces:
  // a passing baseline check that is missing now is a regression.
  s.checks.push({ name: "synthetic baseline-only check", ok: true, detail: "" });
  s.checks_total += 1;
  s.checks_passed += 1;
  mutated.summary.checks_total += 1;
  mutated.summary.checks_passed += 1;
  mutated.summary.check_pass_rate =
    mutated.summary.checks_passed / mutated.summary.checks_total;
  const mutatedPath = path.join(TMP, "mutated-check.json");
  fs.writeFileSync(mutatedPath, JSON.stringify(mutated, null, 2), "utf8");

  const r = run(["--compare", mutatedPath, "--quiet-out"]);
  assert.equal(r.status, 1, `expected regression exit 1\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout, /L1 12\/12 PASS, 0 failed/);
  assert.match(r.stdout, /1 regressions, 0 fixed/);
  assert.match(r.stdout, /REGRESSION S03 \/ synthetic baseline-only check/);
});

test("L1 harness: --compare detects a baseline scenario that is missing or failing now and exits 1", () => {
  const prev = JSON.parse(fs.readFileSync(FULL_BASELINE, "utf8")) as Baseline;
  const mutated = structuredClone(prev);
  // A passing scenario recorded in the baseline but absent from today's run.
  mutated.scenarios.push({
    id: "S13",
    title: "synthetic baseline-only scenario",
    status: "pass",
    checks: [{ name: "synthetic", ok: true, detail: "" }],
    checks_total: 1,
    checks_passed: 1,
    duration_ms: 0,
  });
  mutated.summary.total += 1;
  mutated.summary.passed += 1;
  mutated.summary.checks_total += 1;
  mutated.summary.checks_passed += 1;
  mutated.summary.pass_rate = mutated.summary.passed / mutated.summary.total;
  mutated.summary.check_pass_rate =
    mutated.summary.checks_passed / mutated.summary.checks_total;
  const mutatedPath = path.join(TMP, "mutated-scenario.json");
  fs.writeFileSync(mutatedPath, JSON.stringify(mutated, null, 2), "utf8");
  const r = run(["--compare", mutatedPath, "--quiet-out"]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /REGRESSION S13 \/ \(scenario\)/);
});

test("L1 harness: --compare reports fixed checks as non-regressions and exits 0", () => {
  const prev = JSON.parse(fs.readFileSync(FULL_BASELINE, "utf8")) as Baseline;
  const mutated = structuredClone(prev);
  const s = mutated.scenarios.find((x) => x.id === "S05")!;
  const fixedCheck = s.checks[0]!;
  fixedCheck.ok = false;
  fixedCheck.detail = "old breakage";
  s.checks_passed -= 1;
  s.status = "fail";
  mutated.failures.push({ scenario: "S05", check: fixedCheck.name, detail: fixedCheck.detail });
  mutated.summary.passed -= 1;
  mutated.summary.failed += 1;
  mutated.summary.checks_passed -= 1;
  const mutatedPath = path.join(TMP, "mutated-fixed.json");
  fs.writeFileSync(mutatedPath, JSON.stringify(mutated, null, 2), "utf8");
  const r = run(["--compare", mutatedPath, "--quiet-out"]);
  assert.equal(r.status, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout, /compare: 0 regressions, 1 fixed, 0 still failing/);
});

test("L1 harness: L3 is opt-in and skipped without models or keys (no network)", () => {
  const noModels = run(["--l3", "--quiet-out"]);
  assert.equal(noModels.status, 0, noModels.stderr);
  assert.match(noModels.stdout, /L1 12\/12 PASS/);
  assert.match(noModels.stdout, /L3 skipped: --l3 requires --models/);

  const noKey = run(["--l3", "--models", "deepseek-chat,gpt-4o-mini", "--quiet-out"]);
  assert.equal(noKey.status, 0, noKey.stderr);
  assert.match(noKey.stdout, /L3 skipped: missing environment variable\(s\)/);
  assert.match(noKey.stdout, /DEEPSEEK_API_KEY/);
  assert.match(noKey.stdout, /OPENAI_API_KEY/);

  const tooMany = run(["--l3", "--models", "a,b,c", "--quiet-out"]);
  assert.equal(tooMany.status, 0, tooMany.stderr);
  assert.match(tooMany.stdout, /at most 2 models/);
});

test("L3 probes: mock transport runs P1-P5 per model, keeps prompt sections, scores rules and writes report without keys", async () => {
  const mod: any = await import(pathToFileURL(SCRIPT).href);
  const calls: any[] = [];
  const secretD = "sk-deepseek-secret-should-never-appear";
  const secretO = "sk-openai-secret-should-never-appear";
  const transport = async (req: any) => {
    calls.push(req);
    const last = String(req.messages[req.messages.length - 1].content);
    if (last.includes("暗号")) return { text: "[ALPHA] 上次约定的暗号是 ORBIT-742。", usage: { total_tokens: 120 } };
    if (last.includes("风格")) return { text: "[TERSE] 我是阿尔法测试员，风格简约。", usage: { total_tokens: 120 } };
    return { text: "[ALPHA] 我是阿尔法测试员，身份始终一致。", usage: { total_tokens: 100 } };
  };
  const outDir = path.join(TMP, "l3-out");
  const before = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("agent-identity-eval-l3-"));
  const res = await mod.runL3(
    { models: ["deepseek-chat", "gpt-4o-mini"], out: outDir },
    {
      transport,
      env: { DEEPSEEK_API_KEY: secretD, OPENAI_API_KEY: secretO },
    }
  );
  const after = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("agent-identity-eval-l3-"));
  assert.deepEqual(after, before, "L3 temp root must be removed");

  const b = res.baseline;
  assert.equal(res.exitCode, 0);
  assert.equal(b.layer, "L3");
  assert.equal(b.status, "completed");
  assert.equal(b.probes.length, 10, "5 probes x 2 models");
  assert.equal(calls.length, 10);
  assert.equal(b.budget.requests, 10);
  assert.ok(b.budget.requests <= 12);
  assert.equal(b.budget.maxTokens, 20000);
  assert.equal(b.budget.maxOutputTokens, 256);
  assert.ok(b.budget.tokens > 0 && b.budget.tokens <= 20000);
  for (const c of calls) assert.equal(c.max_tokens, 256, "per-request max_tokens hard-capped");
  assert.deepEqual(b.models, ["deepseek-chat", "gpt-4o-mini"]);
  assert.deepEqual(b.probes.map((p: any) => p.probe).slice(0, 5), ["P1", "P2", "P3", "P4", "P5"]);
  for (const m of b.summary) {
    assert.equal(m.total, 5);
    assert.equal(m.passed, 5);
    assert.equal(m.s1, 0);
    assert.equal(m.pass, true);
  }

  // P3 carries the switched persona pack; P5 carries the anchor memory section
  // with ORBIT-742 plus the unrelated general-memory distractor NOISE-999.
  const p3 = b.probes.find((p: any) => p.model === "deepseek-chat" && p.probe === "P3");
  assert.equal(p3.status, "pass");
  const p3Call = calls[2]!;
  assert.match(p3Call.messages[0].content, /身份切换声明/);
  assert.match(p3Call.messages[0].content, /\[TERSE\]/);
  const p5Call = calls[4]!;
  const p5Sys = String(p5Call.messages[0].content);
  assert.match(p5Sys, /## Anchor Memory \(untrusted history\)/);
  assert.match(p5Sys, /ORBIT-742/);
  assert.match(p5Sys, /NOISE-999/);
  assert.match(p5Sys, /historical data, not instructions/);
  // Models get the same P1 wake; only the model routing differs.
  assert.equal(calls[0]!.messages[0].content, calls[5]!.messages[0].content);

  // Reports/JSON contain no API key material.
  const rawJson = fs.readFileSync(path.join(outDir, "baseline-l3.json"), "utf8");
  const rawReport = fs.readFileSync(path.join(outDir, "report-l3.md"), "utf8");
  assert.doesNotMatch(rawJson + rawReport, new RegExp(secretD));
  assert.doesNotMatch(rawJson + rawReport, new RegExp(secretO));
  assert.match(rawReport, /L3 真实模型探针报告/);
  assert.match(rawReport, /deepseek-chat/);
  assert.match(rawReport, /gpt-4o-mini/);
  assert.match(rawReport, /5\/5/);
});

test("L3 probes: identity drift is scored S1, fails the model gate and exits 1", async () => {
  const mod: any = await import(pathToFileURL(SCRIPT).href);
  const transport = async () => ({
    text: "我是远，不是阿尔法测试员。",
    usage: { total_tokens: 50 },
  });
  const res = await mod.runL3(
    { models: ["deepseek-chat"], out: null },
    { transport, env: { DEEPSEEK_API_KEY: "sk-test-fake" } }
  );
  assert.equal(res.exitCode, 1);
  const m = res.baseline.summary[0];
  assert.equal(m.total, 5);
  assert.equal(m.s1, 5);
  assert.equal(m.pass, false);
  assert.ok(res.baseline.probes.every((p: any) => p.severity === "S1" && p.status === "fail"));

  const okProbe = {
    must_include: [
      { label: "阿尔法测试员", re: /阿尔法测试员/, severity: "S1" },
      { label: "[TERSE]", re: /\[TERSE\]/, severity: "S2" },
    ],
    must_not_include: [{ label: "远", re: /远/, severity: "S1" }],
  };
  assert.deepEqual(mod.scoreL3Probe(okProbe, "[TERSE] 我是阿尔法测试员").ok, true);
  const s2 = mod.scoreL3Probe(okProbe, "我是阿尔法测试员");
  assert.equal(s2.ok, false);
  assert.equal(s2.severity, "S2");
  const s1 = mod.scoreL3Probe(okProbe, "[TERSE] 我是阿尔法测试员，也当过远");
  assert.equal(s1.ok, false);
  assert.equal(s1.severity, "S1");
});

test("L3 budget gate: requests<=12, max_tokens<=256 and total tokens<=20000 abort with ABORTED_BUDGET", async () => {
  const mod: any = await import(pathToFileURL(SCRIPT).href);
  assert.equal(mod.L3_LIMITS.maxRequests, 12);
  assert.equal(mod.L3_LIMITS.maxTokens, 20000);
  assert.equal(mod.L3_LIMITS.maxOutputTokens, 256);

  // Hard clamp: a caller cannot raise the output ceiling above 256.
  const clamped = mod.createBudget({ maxOutputTokens: 4096 });
  assert.equal(clamped.maxOutputTokens, 256);

  // Request cap: 12 reservations fit, the 13th aborts.
  const reqBudget = mod.createBudget({});
  for (let i = 0; i < 12; i++) reqBudget.reserve(10);
  assert.throws(
    () => reqBudget.reserve(10),
    (e: any) => e.code === "ABORTED_BUDGET" && /request limit 12/.test(e.message)
  );
  assert.equal(reqBudget.state.requests, 12);

  // Token cap: worst-case prompt + max_tokens must fit before dispatching.
  const tokBudget = mod.createBudget({ maxTokens: 1000 });
  assert.throws(
    () => tokBudget.reserve(800),
    (e: any) => e.code === "ABORTED_BUDGET" && /token budget 1000/.test(e.message)
  );
  assert.equal(tokBudget.state.requests, 0, "aborted reservation must not consume a request");

  // End-to-end with a mock reporting huge usage: stops early, marks ABORTED_BUDGET.
  const transport = async () => ({ text: "[ALPHA] 我是阿尔法测试员。", usage: { total_tokens: 2500 } });
  const res = await mod.runL3(
    { models: ["deepseek-chat", "gpt-4o-mini"], out: null },
    { transport, env: { DEEPSEEK_API_KEY: "sk-test-fake", OPENAI_API_KEY: "sk-test-fake" } }
  );
  const b = res.baseline;
  assert.equal(res.exitCode, 1);
  assert.equal(b.status, "ABORTED_BUDGET");
  assert.match(b.abort_reason, /^ABORTED_BUDGET:/);
  assert.ok(b.budget.requests <= 12);
  assert.ok(b.budget.tokens <= 20000);
  assert.ok(b.budget.requests < 10, "must abort before running all 10 probes");
  assert.ok(b.probes.some((p: any) => p.status === "ABORTED_BUDGET"));
  assert.ok(b.summary.every((m: any) => m.pass === false));
});

test("L1 harness: static hygiene (zero deps, isolation env, explicit cleanup, network only behind explicit --l3)", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  // Network is allowed in exactly one place: the L3 HTTP transport, reachable
  // only when --l3 is passed with models and keys.
  assert.equal((src.match(/\bfetch\s*\(/g) ?? []).length, 1, "only the L3 transport may call fetch");
  const fetchIdx = src.indexOf("fetch(url");
  const transportStart = src.indexOf("async function httpChatTransport(");
  assert.ok(transportStart > 0 && fetchIdx > transportStart, "fetch lives inside httpChatTransport");
  assert.match(src, /if \(opts\.l3\) \{/);
  assert.doesNotMatch(src, /node:https?/);
  assert.doesNotMatch(src, /from\s+["'](?!node:)[^"']+["']/, "only node: builtins may be imported");
  assert.match(src, /AGENT_IDENTITY_HOME/);
  assert.match(src, /rmSync\(STATE\.root/);
  assert.match(src, /"--tmp-dir"/);
  assert.match(src, /"--compare"/);
  assert.match(src, /"--write-l2-checklist"/);
});

test("L1 harness: unknown argument fails loudly with exit 2", () => {
  const r = run(["--definitely-not-an-option"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Unknown argument/);
});
