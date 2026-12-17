/**
 * v0.7.0 Phase B — automatic candidate distillation tests (B-1 ~ B-8).
 *
 * Unit tests cover `src/dsh/distill.ts` directly (config, transcript
 * sanitising, parsing, run lifecycle, cursor / limits, failures, audit log
 * redaction). Adapter tests drive the real `apply()` through a fake Cordis
 * context with a fake `ctx.llm` and assert: default off is a hard no-op, idle
 * runs only enter the review inbox, running/disposed/plugin-dispose aborts,
 * no_llm warns once, and failures never surface as unhandled rejections.
 */
import test from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { listCandidates } from "../src/candidate.js";
import { loadDefinitionProposals } from "../src/definition-proposal.js";
import {
  apply,
  inject as pluginInject,
  type AgentIdentityPluginConfig,
  type HostContextLike,
} from "../src/dsh/index.js";
import {
  DEFAULT_DISTILL_CONFIG,
  DISTILL_CURSORS_FILENAME,
  DISTILL_LOG_FILENAME,
  DISTILL_SYSTEM_PROMPT,
  buildDistillTranscript,
  normalizeDistillConfig,
  parseDistillOutput,
  readDistillAuditLog,
  runDistill,
  type DistillAuditRecord,
  type DistillConfig,
  type DistillLlmLike,
  type DistillLlmPreparedCall,
  type DistillLlmStreamChunk,
  type RunDistillOptions,
  type RunDistillResult,
} from "../src/dsh/distill.js";
import { TEST_UID, makeTempDir, rmrf, sleep, writeDirFile, writeIdentity } from "./helpers.js";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

interface UnitEnv {
  root: string;
  stateDir: string;
  identityDir: string;
  uid: string;
}

function unitFixture(t: TestContext): UnitEnv {
  const root = makeTempDir("ai-distill-unit-");
  t.after(() => rmrf(root));
  const identityDir = path.join(root, "identity");
  const stateDir = path.join(root, "state");
  writeIdentity(identityDir, { id: "nova", uid: TEST_UID, name: "Nova" });
  writeDirFile(identityDir, "persona/00-base.md", "# Nova\nPERSONA-BODY-SECRET\n");
  writeDirFile(identityDir, "handoff.md", "HANDOFF-ONLY-SECRET\n");
  return { root, stateDir, identityDir, uid: TEST_UID };
}

interface HumanMessage {
  id: string;
  role: string;
  content: Array<{ type: string; text: string }>;
}

function human(text: string): HumanMessage {
  return { id: randomUUID(), role: "user", content: [{ type: "text", text }] };
}

function assistant(text: string): HumanMessage {
  return { id: randomUUID(), role: "assistant", content: [{ type: "text", text }] };
}

function wakeMessage(text: string): HumanMessage & { source: { kind: string } } {
  return {
    id: randomUUID(),
    role: "user",
    content: [{ type: "text", text }],
    source: { kind: "agent-identity" },
  };
}

const HUMAN_A = "请以后回答都先给结论再给理由。";
const ASSISTANT_A = "好的，我会先给结论。";
const HUMAN_B = "我平时用 Python 写脚本。";

const UNIT_MESSAGES: unknown[] = [human(HUMAN_A), assistant(ASSISTANT_A), human(HUMAN_B)];

function modelOutput(items: unknown[]): string {
  return JSON.stringify({ candidates: items });
}

function memoryItem(quote: string, ref: string, text: string, reason = "用户明确表达"): Record<string, unknown> {
  return { kind: "memory", text, reason, evidence: [{ quote, ref }] };
}

function soulItem(): Record<string, unknown> {
  return {
    kind: "soul",
    text: "回答时先给结论再展开",
    reason: "用户明确要求",
    evidence: [
      { quote: "先给结论再给理由", ref: "m0" },
      { quote: "好的，我会先给结论", ref: "m1" },
    ],
  };
}

function definitionItem(): Record<string, unknown> {
  return {
    kind: "definition",
    text: "你是只给结论的助手。",
    reason: "用户在对话里重新定义职责",
    evidence: [
      { quote: "先给结论再给理由", ref: "m0" },
      { quote: "好的，我会先给结论", ref: "m1" },
    ],
  };
}

function okChunks(output: string, withUsage = false): DistillLlmStreamChunk[] {
  const mid = Math.ceil(output.length / 2);
  const chunks: DistillLlmStreamChunk[] = [
    { type: "text-delta", index: 0, text: output.slice(0, mid) },
    { type: "text-delta", index: 0, text: output.slice(mid) },
  ];
  if (withUsage) {
    chunks.push({
      type: "usage",
      usage: { inputTokens: 111, outputTokens: 22, cacheReadTokens: 3, cacheWriteTokens: 4 },
    });
  }
  chunks.push({ type: "finish", reason: { kind: "stop" } });
  return chunks;
}

// ---------------------------------------------------------------------------
// Fake LLM runtime (ctx.llm.prepareCall -> call.stream -> async iterable)
// ---------------------------------------------------------------------------

interface FakeTurn {
  prepareError?: unknown;
  call?: null;
  chunks?: DistillLlmStreamChunk[];
  streamError?: unknown;
  hang?: boolean;
}

interface PreparedRecord {
  route: Record<string, unknown>;
  configured: Array<Record<string, unknown>>;
  signal: AbortSignal | undefined;
}

interface FakeLlmState {
  prepareCalls: PreparedRecord[];
  streams: number;
  streamOptions: Array<Record<string, unknown>>;
  signals: AbortSignal[];
}

interface FakeLlm {
  llm: DistillLlmLike;
  state: FakeLlmState;
}

function makeFakeLlm(turns: FakeTurn[] = []): FakeLlm {
  const state: FakeLlmState = { prepareCalls: [], streams: 0, streamOptions: [], signals: [] };
  const llm: DistillLlmLike = {
    async prepareCall(route, signal, configure) {
      const callIndex = state.prepareCalls.length;
      const entry: PreparedRecord = { route: { ...route }, configured: [], signal };
      if (typeof configure === "function") {
        entry.configured.push(configure({ temperature: 0.7 }));
      }
      state.prepareCalls.push(entry);
      const preparedConfig: Record<string, unknown> = {
        ...route,
        ...(entry.configured[0] ?? {}),
      };
      const turn: FakeTurn = turns[callIndex] ?? turns[turns.length - 1] ?? {};
      if (turn.prepareError !== undefined) throw turn.prepareError;
      if (turn.call === null) return undefined;
      const prepared: DistillLlmPreparedCall = {
        config: preparedConfig,
        stream(options: Record<string, unknown>): unknown {
          state.streams += 1;
          state.streamOptions.push(options);
          if (
            options["provider"] !== preparedConfig["provider"]
            || options["model"] !== preparedConfig["model"]
            || options["maxTokens"] !== preparedConfig["maxTokens"]
            || options["reasoningEffort"] !== preparedConfig["reasoningEffort"]
          ) {
            const err = new Error("prepared LLM call config changed before adapter dispatch") as Error & { code: string };
            err.code = "INVALID_PREPARED_CALL";
            throw err;
          }
          const sig = options["signal"] as AbortSignal;
          state.signals.push(sig);
          return (async function* (): AsyncGenerator<DistillLlmStreamChunk, void, unknown> {
            if (turn.hang) {
              yield { type: "text-delta", index: 0, text: "partial-output-SECRET" };
              await new Promise<void>((resolve) => {
                if (sig.aborted) {
                  resolve();
                  return;
                }
                sig.addEventListener("abort", () => resolve(), { once: true });
              });
              return;
            }
            for (const chunk of turn.chunks ?? []) {
              if (sig.aborted) return;
              yield chunk;
            }
            if (turn.streamError !== undefined) throw turn.streamError;
          })();
        },
      };
      return prepared;
    },
  };
  return { llm, state };
}

function unitCfg(overrides: Record<string, unknown> = {}): DistillConfig {
  return normalizeDistillConfig({ mode: "idle", provider: "fake", model: "fake-model", ...overrides });
}

function runUnit(
  env: UnitEnv,
  llm: DistillLlmLike | undefined,
  messages: readonly unknown[],
  config: DistillConfig = unitCfg(),
  extra: Partial<RunDistillOptions> = {}
): Promise<RunDistillResult> {
  return runDistill({
    llm,
    config,
    stateDir: env.stateDir,
    identityDir: env.identityDir,
    identityUid: env.uid,
    sessionId: "session-1",
    messages,
    signal: new AbortController().signal,
    warn: () => {},
    retryBackoffMs: 0,
    ...extra,
  });
}

async function waitFor(condition: () => boolean, timeoutMs = 2000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await sleep(5);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out[path.relative(root, full)] = fs.readFileSync(full, "utf8");
    }
  };
  walk(root);
  return out;
}

// ---------------------------------------------------------------------------
// B-8: config validation (strict, default off)
// ---------------------------------------------------------------------------

test("B-8: distill config defaults to off and rejects missing, extra or mistyped fields", () => {
  const fresh = normalizeDistillConfig({});
  assert.deepEqual(fresh, DEFAULT_DISTILL_CONFIG);
  assert.equal(fresh.mode, "off");
  assert.equal(fresh.provider, undefined);
  assert.equal(fresh.model, undefined);
  assert.deepEqual(fresh.kinds, ["memory"]);
  // defaults are not shared mutable state
  fresh.kinds.push("definition");
  assert.deepEqual(DEFAULT_DISTILL_CONFIG.kinds, ["memory"]);
  assert.deepEqual(normalizeDistillConfig({}).kinds, ["memory"]);

  // top-level plugin config: distill must be an object
  for (const bad of [null, [], "idle", 42, true]) {
    assert.throws(
      () => (normalizeDistillConfig as (raw: unknown) => DistillConfig)(bad),
      /config\.distill must be an object/
    );
  }
  assert.throws(() => normalizeDistillConfig({ bogus: 1 }), /unknown field: bogus/);
  // the prompt is fixed: no way to override it through config
  assert.throws(() => normalizeDistillConfig({ prompt: "custom" }), /unknown field: prompt/);
  assert.throws(() => normalizeDistillConfig({ systemPrompt: "custom" }), /unknown field: systemPrompt/);
  assert.throws(() => normalizeDistillConfig({ mode: "always" }), /mode must be/);
  assert.throws(() => normalizeDistillConfig({ mode: "idle" }), /required when mode is "idle"/);
  assert.throws(
    () => normalizeDistillConfig({ mode: "idle", provider: "fake" }),
    /config\.distill\.provider and config\.distill\.model must be configured together/
  );
  assert.throws(
    () => normalizeDistillConfig({ mode: "idle", model: "m" }),
    /config\.distill\.provider and config\.distill\.model must be configured together/
  );
  assert.throws(
    () => normalizeDistillConfig({ mode: "idle", provider: " ", model: "m" }),
    /provider must be a non-empty string/
  );
  assert.throws(
    () => normalizeDistillConfig({ mode: "off", provider: "fake" }),
    /config\.distill\.provider and config\.distill\.model must be configured together/
  );
  assert.throws(
    () => normalizeDistillConfig({ mode: "off", model: "m" }),
    /config\.distill\.provider and config\.distill\.model must be configured together/
  );

  const idleRoute = { mode: "idle", provider: "fake", model: "m" } as const;
  for (const bad of [2, -1, "1", 1.5, null, true]) {
    assert.throws(
      () => normalizeDistillConfig({ ...idleRoute, maxRetries: bad }),
      /maxRetries must be 0 or 1/,
      `maxRetries=${String(bad)}`
    );
  }
  const integerCases: Array<[string, unknown]> = [
    ["windowMessages", 0],
    ["windowMessages", 1.5],
    ["windowMessages", "40"],
    ["maxInputChars", 0],
    ["maxOutputTokens", 0],
    ["timeoutMs", 0],
    ["idleDelayMs", -1],
    ["minNewUserMessages", 0],
    ["maxRunsPerHour", 0],
    ["maxRunsPerDay", 0],
    ["maxCandidatesPerRun", 0],
    ["maxCandidatesPerRun", 11],
  ];
  for (const [key, value] of integerCases) {
    assert.throws(
      () => normalizeDistillConfig({ ...idleRoute, [key]: value }),
      new RegExp(`config\\.distill\\.${key} must be an integer`),
      `${key}=${String(value)}`
    );
  }
  assert.throws(() => normalizeDistillConfig({ ...idleRoute, kinds: "memory" }), /kinds must be an array/);
  assert.throws(
    () => normalizeDistillConfig({ ...idleRoute, kinds: ["chat"] }),
    /kinds entries must be "memory"/
  );
  assert.throws(
    () => normalizeDistillConfig({ ...idleRoute, kinds: ["memory", "memory"] }),
    /repeats/
  );

  const valid = normalizeDistillConfig({
    mode: "idle",
    provider: " fake ",
    model: " m ",
    kinds: ["definition", "memory"],
    windowMessages: 5,
    maxInputChars: 500,
    maxOutputTokens: 100,
    timeoutMs: 1000,
    idleDelayMs: 0,
    minNewUserMessages: 2,
    maxRunsPerHour: 3,
    maxRunsPerDay: 9,
    maxCandidatesPerRun: 2,
    maxRetries: 1,
  });
  assert.deepEqual(valid, {
    mode: "idle",
    provider: "fake",
    model: "m",
    kinds: ["definition", "memory"],
    windowMessages: 5,
    maxInputChars: 500,
    maxOutputTokens: 100,
    timeoutMs: 1000,
    idleDelayMs: 0,
    minNewUserMessages: 2,
    maxRunsPerHour: 3,
    maxRunsPerDay: 9,
    maxCandidatesPerRun: 2,
    maxRetries: 1,
  });
  const offWithRoute = normalizeDistillConfig({ mode: "off", provider: "fake", model: "m" });
  assert.equal(offWithRoute.mode, "off");
  assert.equal(offWithRoute.provider, "fake");
  assert.equal(offWithRoute.model, "m");
  assert.equal(normalizeDistillConfig({ mode: "off" }).provider, undefined);
});

// ---------------------------------------------------------------------------
// B-7: static boundaries — static inject list and distill.ts imports/calls
// ---------------------------------------------------------------------------

test("B-7: static inject list is unchanged and distill.ts only imports read-only/ingest helpers", () => {
  assert.deepEqual(pluginInject, ["workingDirectory", "agents"]);
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const src = fs.readFileSync(path.join(repoRoot, "src", "dsh", "distill.ts"), "utf8");
  for (const forbidden of [
    "decideCandidate(",
    "acceptDefinitionProposal(",
    "rejectDefinitionProposal(",
    "rejectCandidate(",
    "setDefinition(",
    "rememberWithProvider(",
    ".inject(",
  ]) {
    assert.equal(src.includes(forbidden), false, `distill.ts must not contain ${forbidden}`);
  }
  const specifiers = [...src.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(
    [...new Set(specifiers)].sort(),
    [
      "../candidate.js",
      "../settings-schema.js",
      "../util/text.js",
      "node:fs",
      "node:path",
    ].sort()
  );
  const candidateImport = /import\s*\{([^}]*)\}\s*from\s*"\.\.\/candidate\.js"/.exec(src);
  assert.ok(candidateImport, "distill.ts must import from candidate.ts");
  assert.deepEqual(
    candidateImport[1]!.split(",").map((part) => part.trim()).filter(Boolean),
    ["ingestCandidates"]
  );
});

// ---------------------------------------------------------------------------
// B-3: prompt + transcript sanitising + [mN] numbering
// ---------------------------------------------------------------------------

test("B-3: fixed prompt is a module constant that defines the JSON contract and safety rules", () => {
  assert.ok(DISTILL_SYSTEM_PROMPT.includes("Output ONLY one JSON object"));
  assert.ok(DISTILL_SYSTEM_PROMPT.includes('"candidates"'));
  for (const kind of ['"memory"', '"definition"', '"soul"']) {
    assert.ok(DISTILL_SYSTEM_PROMPT.includes(kind));
  }
  assert.ok(DISTILL_SYSTEM_PROMPT.includes("VERBATIM"));
  assert.ok(DISTILL_SYSTEM_PROMPT.includes("Do not copy secrets"));
  assert.ok(DISTILL_SYSTEM_PROMPT.includes("Never invent facts"));
});

test("B-3: transcript drops wakes, reminders, system/tool/non-text blocks and keeps original [mN] ids", () => {
  const messages: unknown[] = [
    { role: "system", content: "SYSTEM-PROMPT-SECRET" },
    wakeMessage("# Wake — 远\nWAKE-BODY-SECRET"),
    {
      role: "user",
      content: [
        { type: "text", text: "<system-reminder>REMINDER-SECRET</system-reminder>\n请记住我喜欢简洁回答。" },
      ],
    },
    {
      role: "assistant",
      content: [
        { type: "text", text: "好的，我会先给结论。" },
        { type: "tool_use", text: "TOOL-BLOCK-SECRET" },
      ],
    },
    { role: "tool", content: [{ type: "text", text: "TOOL-RESULT-SECRET" }] },
    { role: "user", content: [{ type: "image", text: "IMAGE-BLOCK-SECRET" }] },
    {
      role: "assistant",
      content: [{ type: "tool_call", name: "read", arguments: { text: "TOOL-CALL-SECRET" } }],
    },
    { role: "assistant", content: "今天用 Python 写了脚本。" },
  ];
  const built = buildDistillTranscript(messages, { windowMessages: 40, maxInputChars: 12000 });
  assert.equal(
    built.transcript,
    ["[m2 user] 请记住我喜欢简洁回答。", "[m3 assistant] 好的，我会先给结论。", "[m7 assistant] 今天用 Python 写了脚本。"].join(
      "\n"
    )
  );
  assert.equal(built.userMessageCount, 1);
  assert.equal(built.inputMessages, 3);
  assert.equal(built.inputChars, Array.from(built.transcript).length);
  assert.deepEqual(built.window, { from: 2, to: 7 });
  for (const forbidden of [
    "WAKE-BODY-SECRET",
    "REMINDER-SECRET",
    "TOOL-BLOCK-SECRET",
    "TOOL-RESULT-SECRET",
    "IMAGE-BLOCK-SECRET",
    "TOOL-CALL-SECRET",
    "SYSTEM-PROMPT-SECRET",
    "PERSONA-BODY",
    "HANDOFF-ONLY-SECRET",
  ]) {
    assert.equal(built.transcript.includes(forbidden), false, `leaked ${forbidden}`);
  }
  // newlines inside a message are escaped so each message stays one [mN] segment
  const multi = buildDistillTranscript([{ role: "user", content: [{ type: "text", text: "第一行\n第二行" }] }], {
    windowMessages: 40,
    maxInputChars: 12000,
  });
  assert.equal(multi.transcript, "[m0 user] 第一行\\n第二行");
});

test("B-3: tail window and front truncation keep newest context within maxInputChars", () => {
  const m0 = human("OLDEST-" + "a".repeat(60));
  const m1 = assistant("MIDDLE-" + "b".repeat(30));
  const m2 = human("NEWEST-" + "z".repeat(10));
  const all: unknown[] = [m0, m1, m2];

  const windowed = buildDistillTranscript(all, { windowMessages: 2, maxInputChars: 12000 });
  assert.equal(windowed.userMessageCount, 2); // counted over the whole visible array
  assert.equal(
    windowed.transcript,
    ["[m1 assistant] MIDDLE-" + "b".repeat(30), "[m2 user] NEWEST-" + "z".repeat(10)].join("\n")
  );
  assert.deepEqual(windowed.window, { from: 1, to: 2 });
  assert.equal(windowed.transcript.includes("OLDEST-"), false);

  // 158 chars total; limit 80 drops the oldest line from the front and keeps m1+m2
  const trimmed = buildDistillTranscript(all, { windowMessages: 40, maxInputChars: 80 });
  assert.equal(trimmed.transcript, ["[m1 assistant] MIDDLE-" + "b".repeat(30), "[m2 user] NEWEST-" + "z".repeat(10)].join("\n"));
  assert.equal(trimmed.inputChars, 80);
  // limit 60 drops m0 and m1; only the newest line remains
  const tighter = buildDistillTranscript(all, { windowMessages: 40, maxInputChars: 60 });
  assert.equal(tighter.transcript, "[m2 user] NEWEST-" + "z".repeat(10));
  assert.deepEqual(tighter.window, { from: 2, to: 2 });
  assert.equal(tighter.userMessageCount, 2);

  const onlyLong = buildDistillTranscript([human("HEAD-" + "x".repeat(100) + "-TAIL-END")], {
    windowMessages: 40,
    maxInputChars: 25,
  });
  assert.equal(Array.from(onlyLong.transcript).length, 25);
  assert.equal(onlyLong.transcript.endsWith("-TAIL-END"), true);
  assert.equal(onlyLong.transcript.includes("HEAD-"), false);
  assert.deepEqual(onlyLong.entries.map((entry) => entry.index), [0]);
});

// ---------------------------------------------------------------------------
// B-4: output parsing
// ---------------------------------------------------------------------------

test("B-4: parseDistillOutput extracts the JSON object and rejects invalid or oversized output", () => {
  const items = [{ kind: "memory", text: "t", evidence: [{ quote: "q" }] }];
  assert.deepEqual(parseDistillOutput("```json\n" + JSON.stringify({ candidates: items }) + "\n```", 10), items);
  assert.deepEqual(parseDistillOutput('Here: {"candidates":[{"text":"a {brace} b"}]} done', 10), [
    { text: "a {brace} b" },
  ]);
  assert.deepEqual(parseDistillOutput('{"candidates":[]}', 10), []);
  assert.throws(() => parseDistillOutput("no json here", 10));
  assert.throws(() => parseDistillOutput("not json {oops}", 10));
  assert.throws(() => parseDistillOutput('{"items":[]}', 10));
  assert.throws(() => parseDistillOutput('{"candidates":{}}', 10));
  assert.throws(() => parseDistillOutput('{"candidates":[{"a":1},{"a":2},{"a":3}]}', 2));
});

// ---------------------------------------------------------------------------
// B-2 / B-5: the closed loop
// ---------------------------------------------------------------------------

test("B-2/B-5: runDistill calls the model once, ingests open candidates, advances cursor and audits without content", async (t) => {
  const env = unitFixture(t);
  const valid = modelOutput([memoryItem("先给结论再给理由", "m0", "用户喜欢先听结论再听理由")]);
  const fake = makeFakeLlm([{ chunks: okChunks(valid, true) }]);

  const result = await runUnit(env, fake.llm, UNIT_MESSAGES);
  assert.equal(result.outcome, "ok");
  assert.equal(result.reason, undefined);
  assert.equal(fake.state.prepareCalls.length, 1);
  assert.equal(fake.state.streams, 1);

  const call = fake.state.prepareCalls[0]!;
  assert.deepEqual(call.route, { provider: "fake", model: "fake-model", maxTokens: 1500 });
  assert.equal("purpose" in call.route, false);
  assert.equal("sessionId" in call.route, false);
  // Do not force a reasoning effort: adapters validate it per model, and
  // providers such as deepseek-account reject "least".
  assert.equal(call.configured.length, 0);

  const streamOptions = fake.state.streamOptions[0]!;
  assert.equal(streamOptions["system"], DISTILL_SYSTEM_PROMPT);
  assert.equal(streamOptions["maxTokens"], 1500);
  assert.equal(streamOptions["provider"], "fake");
  assert.equal(streamOptions["model"], "fake-model");
  assert.ok(streamOptions["signal"] instanceof AbortSignal);
  const transcript = ["[m0 user] " + HUMAN_A, "[m1 assistant] " + ASSISTANT_A, "[m2 user] " + HUMAN_B].join("\n");
  assert.deepEqual(streamOptions["messages"], [{ role: "user", content: [{ type: "text", text: transcript }] }]);

  // candidate is written to the review inbox only
  const open = await listCandidates(env.identityDir);
  assert.equal(open.length, 1);
  const candidate = open[0]!;
  assert.equal(candidate.kind, "memory");
  assert.equal(candidate.text, "用户喜欢先听结论再听理由");
  assert.equal(candidate.reason, "用户明确表达");
  assert.equal(candidate.author, "agent");
  assert.equal(candidate.origin, "distill");
  assert.equal(candidate.status, "open");
  assert.equal(candidate.origin_session, "session-1");
  assert.equal(candidate.window?.from, 0);
  assert.equal(candidate.window?.to, 2);
  assert.equal(candidate.evidence[0]!.quote, "先给结论再给理由");
  assert.equal(candidate.evidence[0]!.ref, "m0");
  assert.equal(candidate.evidence[0]!.source, "transcript");
  assert.equal(candidate.evidence[0]!.verified, true);
  assert.equal(candidate.decided_by, "user");

  // no identity mutation beyond the candidate inbox
  assert.equal(fs.existsSync(path.join(env.identityDir, "soul")), false);
  assert.equal(
    fs.readFileSync(path.join(env.identityDir, "persona", "00-base.md"), "utf8"),
    "# Nova\nPERSONA-BODY-SECRET\n"
  );

  // audit log: metadata only, no transcript / candidate text / absolute paths
  const log = readDistillAuditLog(env.stateDir);
  assert.equal(log.length, 1);
  const record = log[0]!;
  assert.equal(record.outcome, "ok");
  assert.equal(record.reason, undefined);
  assert.equal(record.session, "session-1");
  assert.equal(record.identity_uid, TEST_UID);
  assert.deepEqual(record.route, { provider: "fake", model: "fake-model" });
  assert.equal(record.counts.input_messages, 3);
  assert.equal(record.counts.input_chars, Array.from(transcript).length);
  assert.deepEqual(record.counts.proposed, { memory: 1, definition: 0, soul: 0 });
  assert.deepEqual(record.counts.written, { memory: 1, definition: 0, soul: 0 });
  assert.deepEqual(record.counts.dropped, {});
  assert.deepEqual(record.window, { from: 0, to: 2 });
  assert.match(record.digest ?? "", /^[0-9a-f]{64}$/);
  assert.deepEqual(record.usage, {
    input_tokens: 111,
    output_tokens: 22,
    cache_read_tokens: 3,
    cache_write_tokens: 4,
  });
  assert.equal(typeof record.duration_ms, "number");
  const rawLog = fs.readFileSync(path.join(env.stateDir, DISTILL_LOG_FILENAME), "utf8");
  for (const secret of [
    "先给结论",
    "用户喜欢先听结论再听理由",
    "Python",
    "PERSONA-BODY-SECRET",
    "HANDOFF-ONLY-SECRET",
    env.root,
    env.identityDir,
    env.stateDir,
  ]) {
    assert.equal(rawLog.includes(secret), false, `audit log leaked ${secret}`);
  }

  // cursor advanced
  const cursors = JSON.parse(fs.readFileSync(path.join(env.stateDir, DISTILL_CURSORS_FILENAME), "utf8"));
  assert.equal(cursors["session-1"].seenUserMessages, 2);

  // no new human message → skipped without calling the model
  const second = await runUnit(env, fake.llm, UNIT_MESSAGES);
  assert.equal(second.outcome, "skipped");
  assert.equal(second.reason, "no_new_input");
  assert.equal(fake.state.prepareCalls.length, 1);
  assert.equal(fake.state.streams, 1);
  assert.equal(readDistillAuditLog(env.stateDir).length, 2);

  // a new human message re-opens the gate; new [mN] ids keep counting
  const valid2 = modelOutput([memoryItem("以后代码都用 TypeScript", "m3", "用户偏好用 TypeScript 写代码")]);
  const fake2 = makeFakeLlm([{ chunks: okChunks(valid2) }]);
  const messages2 = [...UNIT_MESSAGES, human("以后代码都用 TypeScript。")];
  const third = await runUnit(env, fake2.llm, messages2);
  assert.equal(third.outcome, "ok");
  assert.equal(fake2.state.prepareCalls.length, 1);
  const messagesArg = fake2.state.streamOptions[0]!["messages"] as Array<{
    role: string;
    content: Array<{ text: string }>;
  }>;
  assert.ok(messagesArg[0]!.content[0]!.text.includes("[m3 user] 以后代码都用 TypeScript。"));
  assert.equal((await listCandidates(env.identityDir)).length, 2);
  const cursors2 = JSON.parse(fs.readFileSync(path.join(env.stateDir, DISTILL_CURSORS_FILENAME), "utf8"));
  assert.equal(cursors2["session-1"].seenUserMessages, 3);
});

// ---------------------------------------------------------------------------
// B-5 / B-6: cursor advance on failure + hour/day budgets
// ---------------------------------------------------------------------------

test("B-5/B-6: malformed model output fails the run, writes no candidate, advances cursor and counts toward limits", async (t) => {
  const env = unitFixture(t);
  const fake1 = makeFakeLlm([
    {
      chunks: [
        { type: "text-delta", index: 0, text: "I cannot comply with that." },
        { type: "finish", reason: { kind: "stop" } },
      ],
    },
  ]);
  const r1 = await runUnit(env, fake1.llm, UNIT_MESSAGES, unitCfg({ maxRunsPerHour: 1 }));
  assert.equal(r1.outcome, "failed");
  assert.equal(r1.reason, "DISTILL_INVALID_OUTPUT");
  assert.equal(fs.existsSync(path.join(env.identityDir, "candidates.jsonl")), false);
  const log = readDistillAuditLog(env.stateDir);
  assert.equal(log.length, 1);
  assert.equal(log[0]!.outcome, "failed");
  assert.equal(log[0]!.reason, "DISTILL_INVALID_OUTPUT");
  const cursors = JSON.parse(fs.readFileSync(path.join(env.stateDir, DISTILL_CURSORS_FILENAME), "utf8"));
  assert.equal(cursors["session-1"].seenUserMessages, 2);

  // cursor advanced: same messages skip without calling the model
  const valid = modelOutput([memoryItem("先给结论再给理由", "m0", "用户喜欢先听结论再听理由")]);
  const fake2 = makeFakeLlm([{ chunks: okChunks(valid) }]);
  const r2 = await runUnit(env, fake2.llm, UNIT_MESSAGES, unitCfg({ maxRunsPerHour: 1 }));
  assert.equal(r2.outcome, "skipped");
  assert.equal(r2.reason, "no_new_input");
  assert.equal(fake2.state.prepareCalls.length, 0);

  // new message arrives, but the failed run already consumed the hourly budget
  const messages2 = [...UNIT_MESSAGES, human("以后代码都用 TypeScript。")];
  const fake3 = makeFakeLlm([{ chunks: okChunks(valid) }]);
  const r3 = await runUnit(env, fake3.llm, messages2, unitCfg({ maxRunsPerHour: 1 }));
  assert.equal(r3.outcome, "skipped");
  assert.equal(r3.reason, "rate_limited");
  assert.equal(fake3.state.prepareCalls.length, 0);
  const cursorsAfter = JSON.parse(fs.readFileSync(path.join(env.stateDir, DISTILL_CURSORS_FILENAME), "utf8"));
  assert.equal(cursorsAfter["session-1"].seenUserMessages, 2); // rate_limited did not advance the cursor
});

test("B-5: daily limit blocks a later run and skipped runs never consume budget", async (t) => {
  const env = unitFixture(t);
  const valid = modelOutput([memoryItem("先给结论再给理由", "m0", "用户喜欢先听结论再听理由")]);
  const fake = makeFakeLlm([{ chunks: okChunks(valid) }, { chunks: okChunks(valid) }]);
  const r1 = await runUnit(env, fake.llm, UNIT_MESSAGES, unitCfg({ maxRunsPerHour: 10, maxRunsPerDay: 1 }));
  assert.equal(r1.outcome, "ok");
  const messages2 = [...UNIT_MESSAGES, human("以后代码都用 TypeScript。")];
  const r2 = await runUnit(env, fake.llm, messages2, unitCfg({ maxRunsPerHour: 10, maxRunsPerDay: 1 }));
  assert.equal(r2.outcome, "skipped");
  assert.equal(r2.reason, "rate_limited");
  assert.equal(fake.state.prepareCalls.length, 1);

  // a fresh state dir: skipped(no_llm) does not consume the only hourly slot
  const env2 = unitFixture(t);
  const rate1 = unitCfg({ maxRunsPerHour: 1, maxRunsPerDay: 20 });
  const noLlm = await runUnit(env2, undefined, UNIT_MESSAGES, rate1);
  assert.equal(noLlm.outcome, "skipped");
  assert.equal(noLlm.reason, "no_llm");
  const okFake = makeFakeLlm([{ chunks: okChunks(valid) }]);
  const ok2 = await runUnit(env2, okFake.llm, UNIT_MESSAGES, rate1);
  assert.equal(ok2.outcome, "ok");
  assert.equal(okFake.state.prepareCalls.length, 1);
});

// ---------------------------------------------------------------------------
// B-5: skip paths never call the model and never consume budget or cursor
// ---------------------------------------------------------------------------

test("B-5: no_llm / unbound_identity / blank_session / no_new_input skip before any model call", async (t) => {
  const env = unitFixture(t);
  const valid = modelOutput([memoryItem("先给结论再给理由", "m0", "用户喜欢先听结论再听理由")]);
  const fake = makeFakeLlm([{ chunks: okChunks(valid) }]);
  const base = unitCfg({ maxRunsPerHour: 1 });
  const cases: Array<[string, () => Promise<RunDistillResult>]> = [
    ["no_llm", () => runUnit(env, undefined, UNIT_MESSAGES, base)],
    ["no_llm", () => runUnit(env, {}, UNIT_MESSAGES, base)],
    ["unbound_identity", () => runUnit(env, fake.llm, UNIT_MESSAGES, base, { identityDir: undefined })],
    ["unbound_identity", () => runUnit(env, fake.llm, UNIT_MESSAGES, base, { identityUid: "" })],
    ["blank_session", () => runUnit(env, fake.llm, [], base)],
    ["no_new_input", () => runUnit(env, fake.llm, [assistant("只有助手消息")], base)],
    [
      "no_new_input",
      () =>
        runUnit(
          env,
          fake.llm,
          [
            wakeMessage("# Wake — 远\nWAKE-ONLY-SECRET"),
            { role: "user", content: [{ type: "text", text: "<system-reminder>only reminder</system-reminder>" }] },
          ],
          base
        ),
    ],
  ];
  for (const [reason, make] of cases) {
    const r = await make();
    assert.equal(r.outcome, "skipped", reason);
    assert.equal(r.reason, reason);
  }
  assert.equal(fake.state.prepareCalls.length, 0);
  assert.equal(fake.state.streams, 0);
  assert.equal(readDistillAuditLog(env.stateDir).length, cases.length);
  assert.equal(fs.existsSync(path.join(env.stateDir, DISTILL_CURSORS_FILENAME)), false);

  // none of those skipped records counted toward maxRunsPerHour: 1
  const ok = await runUnit(env, fake.llm, UNIT_MESSAGES, base);
  assert.equal(ok.outcome, "ok");
  assert.equal(fake.state.prepareCalls.length, 1);
  assert.equal((await listCandidates(env.identityDir)).length, 1);

  // wake-only session after a completed run still yields no_new_input and does not touch the cursor
  const before = fs.readFileSync(path.join(env.stateDir, DISTILL_CURSORS_FILENAME), "utf8");
  const fake2 = makeFakeLlm([]);
  const rWake = await runUnit(env, fake2.llm, [wakeMessage("# Wake — 远\nbody")], unitCfg({ maxRunsPerHour: 10 }));
  assert.equal(rWake.outcome, "skipped");
  assert.equal(rWake.reason, "no_new_input");
  assert.equal(fs.readFileSync(path.join(env.stateDir, DISTILL_CURSORS_FILENAME), "utf8"), before);
});

// ---------------------------------------------------------------------------
// B-4 / B-6: aborts, timeouts
// ---------------------------------------------------------------------------

test("B-4/B-6: pre-aborted signals, timeouts and external aborts stop runs without writes or rejections", async (t) => {
  // pre-aborted
  const env1 = unitFixture(t);
  const pre = new AbortController();
  pre.abort("stop-now");
  const fakePre = makeFakeLlm([
    { chunks: okChunks(modelOutput([memoryItem("先给结论再给理由", "m0", "用户喜欢先听结论再听理由")])) },
  ]);
  const rPre = await runUnit(env1, fakePre.llm, UNIT_MESSAGES, unitCfg(), { signal: pre.signal });
  assert.equal(rPre.outcome, "aborted");
  assert.equal(rPre.reason, "stop-now");
  assert.equal(fakePre.state.prepareCalls.length, 0);
  assert.equal(fs.existsSync(path.join(env1.identityDir, "candidates.jsonl")), false);
  assert.equal(readDistillAuditLog(env1.stateDir)[0]!.outcome, "aborted");

  // external abort mid-stream
  const env2 = unitFixture(t);
  const external = new AbortController();
  const fakeHang = makeFakeLlm([{ hang: true }]);
  const pending = runUnit(env2, fakeHang.llm, UNIT_MESSAGES, unitCfg({ timeoutMs: 5000 }), {
    signal: external.signal,
  });
  await waitFor(() => fakeHang.state.streams === 1, 2000, "hanging stream");
  external.abort("running");
  const rHang = await pending;
  assert.equal(rHang.outcome, "aborted");
  assert.equal(rHang.reason, "running");
  assert.equal(fakeHang.state.signals[0]!.aborted, true);
  assert.equal(fs.existsSync(path.join(env2.identityDir, "candidates.jsonl")), false);
  assert.equal(readDistillAuditLog(env2.stateDir)[0]!.outcome, "aborted");
  assert.equal(readDistillAuditLog(env2.stateDir)[0]!.reason, "running");
  assert.equal(fs.existsSync(path.join(env2.stateDir, DISTILL_CURSORS_FILENAME)), false);

  // timeout aborts the call and records aborted/timeout
  const env3 = unitFixture(t);
  const fakeTimeout = makeFakeLlm([{ hang: true }]);
  const rTimeout = await runUnit(env3, fakeTimeout.llm, UNIT_MESSAGES, unitCfg({ timeoutMs: 25 }));
  assert.equal(rTimeout.outcome, "aborted");
  assert.equal(rTimeout.reason, "timeout");
  assert.equal(fakeTimeout.state.signals[0]!.aborted, true);
  assert.equal(fs.existsSync(path.join(env3.identityDir, "candidates.jsonl")), false);
  const timeoutLog = readDistillAuditLog(env3.stateDir);
  assert.equal(timeoutLog[0]!.outcome, "aborted");
  assert.equal(timeoutLog[0]!.reason, "timeout");
  assert.equal(timeoutLog[0]!.counts.written.memory, 0);
  assert.equal(fs.existsSync(path.join(env3.stateDir, DISTILL_CURSORS_FILENAME)), false);
});

// ---------------------------------------------------------------------------
// B-6: RATE_LIMIT retry policy
// ---------------------------------------------------------------------------

test("B-6: RATE_LIMIT retries at most once when maxRetries=1 and is skipped by default", async (t) => {
  const valid = modelOutput([memoryItem("先给结论再给理由", "m0", "用户喜欢先听结论再听理由")]);

  // RATE_LIMIT thrown from prepareCall, then success
  const env1 = unitFixture(t);
  const rateErr = Object.assign(new Error("rate limited"), { code: "RATE_LIMIT" });
  const fakeRetry = makeFakeLlm([{ prepareError: rateErr }, { chunks: okChunks(valid) }]);
  const r1 = await runUnit(env1, fakeRetry.llm, UNIT_MESSAGES, unitCfg({ maxRetries: 1 }));
  assert.equal(r1.outcome, "ok");
  assert.equal(fakeRetry.state.prepareCalls.length, 2);
  assert.equal((await listCandidates(env1.identityDir)).length, 1);

  // RATE_LIMIT in the finish reason, then success
  const env2 = unitFixture(t);
  const fakeRetry2 = makeFakeLlm([
    { chunks: [{ type: "finish", reason: { kind: "error", failure: { code: "RATE_LIMIT" } } }] },
    { chunks: okChunks(valid) },
  ]);
  const r2 = await runUnit(env2, fakeRetry2.llm, UNIT_MESSAGES, unitCfg({ maxRetries: 1 }));
  assert.equal(r2.outcome, "ok");
  assert.equal(fakeRetry2.state.prepareCalls.length, 2);
  assert.equal(fakeRetry2.state.streams, 2);

  // default maxRetries=0: a single RATE_LIMIT is skipped, not retried
  const env3 = unitFixture(t);
  const fakeNoRetry = makeFakeLlm([
    { chunks: [{ type: "finish", reason: { kind: "error", failure: { code: "RATE_LIMIT" } } }] },
    { chunks: okChunks(valid) },
  ]);
  const r3 = await runUnit(env3, fakeNoRetry.llm, UNIT_MESSAGES, unitCfg());
  assert.equal(r3.outcome, "skipped");
  assert.equal(r3.reason, "RATE_LIMIT");
  assert.equal(fakeNoRetry.state.prepareCalls.length, 1);
  assert.equal(fakeNoRetry.state.streams, 1);
  assert.equal(fs.existsSync(path.join(env3.identityDir, "candidates.jsonl")), false);

  // maxRetries=1 but RATE_LIMIT twice → skipped RATE_LIMIT after two attempts
  const env4 = unitFixture(t);
  const errChunks: DistillLlmStreamChunk[] = [
    { type: "finish", reason: { kind: "error", failure: { code: "RATE_LIMIT" } } },
  ];
  const fakeTwice = makeFakeLlm([{ chunks: errChunks }, { chunks: errChunks }]);
  const r4 = await runUnit(env4, fakeTwice.llm, UNIT_MESSAGES, unitCfg({ maxRetries: 1 }));
  assert.equal(r4.outcome, "skipped");
  assert.equal(r4.reason, "RATE_LIMIT");
  assert.equal(fakeTwice.state.prepareCalls.length, 2);
});

// ---------------------------------------------------------------------------
// B-6: failure isolation — every failure is absorbed and never writes candidates
// ---------------------------------------------------------------------------

test("B-6: NO_ADAPTER, stream errors, error chunks, aborted finish and bad shapes never reject or write", async (t) => {
  const env = unitFixture(t);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
  });
  const cases: Array<{ name: string; setup: () => DistillLlmLike; outcome: string; reason: string }> = [
    {
      name: "finish error NO_ADAPTER",
      setup: () =>
        makeFakeLlm([
          { chunks: [{ type: "finish", reason: { kind: "error", failure: { code: "NO_ADAPTER" } } }] },
        ]).llm,
      outcome: "skipped",
      reason: "NO_ADAPTER",
    },
    {
      name: "prepareCall rejects NO_ADAPTER",
      setup: () =>
        makeFakeLlm([{ prepareError: Object.assign(new Error("no adapter"), { code: "NO_ADAPTER" }) }]).llm,
      outcome: "skipped",
      reason: "NO_ADAPTER",
    },
    {
      name: "prepareCall rejects plain Error",
      setup: () => makeFakeLlm([{ prepareError: new Error("boom") }]).llm,
      outcome: "skipped",
      reason: "LLM_ERROR",
    },
    {
      name: "prepareCall resolves undefined",
      setup: () => makeFakeLlm([{ call: null }]).llm,
      outcome: "skipped",
      reason: "no_llm",
    },
    {
      name: "prepared call has no stream",
      setup: (): DistillLlmLike => ({
        async prepareCall() {
          return {};
        },
      }),
      outcome: "skipped",
      reason: "no_llm",
    },
    {
      name: "stream throws coded error after partial text",
      setup: () =>
        makeFakeLlm([
          {
            chunks: [{ type: "text-delta", index: 0, text: "partial-output-SECRET" }],
            streamError: Object.assign(new Error("net down"), { code: "NETWORK_DOWN" }),
          },
        ]).llm,
      outcome: "skipped",
      reason: "NETWORK_DOWN",
    },
    {
      name: "error chunk",
      setup: () => makeFakeLlm([{ chunks: [{ type: "error", failure: { code: "QUOTA_EXCEEDED" } }] }]).llm,
      outcome: "skipped",
      reason: "QUOTA_EXCEEDED",
    },
    {
      name: "finish aborted",
      setup: () =>
        makeFakeLlm([
          { chunks: [{ type: "finish", reason: { kind: "aborted", failure: { code: "USER_CANCEL" } } }] },
        ]).llm,
      outcome: "aborted",
      reason: "USER_CANCEL",
    },
    {
      name: "unexpected finish kind",
      setup: () => makeFakeLlm([{ chunks: [{ type: "finish", reason: { kind: "length" } }] }]).llm,
      outcome: "skipped",
      reason: "LLM_UNEXPECTED_FINISH",
    },
  ];
  for (const c of cases) {
    const r = await runUnit(env, c.setup(), UNIT_MESSAGES, unitCfg({ maxRunsPerHour: 1000, maxRunsPerDay: 10000 }));
    assert.equal(r.outcome, c.outcome, `${c.name}: reason=${String(r.reason)}`);
    assert.equal(r.reason, c.reason, c.name);
    assert.equal(fs.existsSync(path.join(env.identityDir, "candidates.jsonl")), false, `${c.name} wrote candidates`);
  }
  await sleep(25);
  const log = readDistillAuditLog(env.stateDir);
  assert.equal(log.length, cases.length);
  assert.ok(log.every((r) => r.outcome === "skipped" || r.outcome === "aborted"));
  const loggedSignals = log.filter((r) => r.outcome === "aborted").length;
  assert.equal(loggedSignals, 1);
  const rawLog = fs.readFileSync(path.join(env.stateDir, DISTILL_LOG_FILENAME), "utf8");
  assert.equal(rawLog.includes("partial-output-SECRET"), false);
  assert.equal(rawLog.includes("请以后"), false);
  assert.equal(unhandled.length, 0);
  // no ok/failed run happened: cursor file is never written
  assert.equal(fs.existsSync(path.join(env.stateDir, DISTILL_CURSORS_FILENAME)), false);
});

test("B-6: finish.kind max-tokens is accepted when the JSON is complete", async (t) => {
  const env = unitFixture(t);
  const valid = modelOutput([memoryItem("先给结论再给理由", "m0", "用户喜欢先听结论再听理由")]);
  const fake = makeFakeLlm([
    {
      chunks: [
        { type: "text-delta", index: 0, text: valid },
        { type: "finish", reason: { kind: "max-tokens" } },
      ],
    },
  ]);
  const r = await runUnit(env, fake.llm, UNIT_MESSAGES);
  assert.equal(r.outcome, "ok");
  assert.equal((await listCandidates(env.identityDir)).length, 1);
});

// ---------------------------------------------------------------------------
// B-5 / B-6: kind filter, definition routing, per-item drops
// ---------------------------------------------------------------------------

test("B-5/B-6: kind filter, definition routing and per-item drops are accounted in the audit log", async (t) => {
  // only memory enabled: soul is dropped KIND_FILTERED before ingest
  const env1 = unitFixture(t);
  const output = modelOutput([
    memoryItem("先给结论再给理由", "m0", "用户喜欢先听结论再听理由"),
    soulItem(),
  ]);
  const fake1 = makeFakeLlm([{ chunks: okChunks(output) }]);
  const r1 = await runUnit(env1, fake1.llm, UNIT_MESSAGES, unitCfg({ kinds: ["memory"] }));
  assert.equal(r1.outcome, "ok");
  assert.equal(r1.record.counts.proposed.soul, 1);
  assert.equal(r1.record.counts.written.soul, 0);
  assert.equal(r1.record.counts.dropped["KIND_FILTERED"], 1);
  const open1 = await listCandidates(env1.identityDir);
  assert.deepEqual(open1.map((c) => c.kind), ["memory"]);

  // invalid item & evidence mismatch are dropped per item; the run itself stays ok
  const env2 = unitFixture(t);
  const badOutput = modelOutput([
    { kind: "memory", text: "没有证据的候选" },
    memoryItem("这句话不在对话里", "m0", "证据不在原文"),
  ]);
  const fake2 = makeFakeLlm([{ chunks: okChunks(badOutput) }]);
  const r2 = await runUnit(env2, fake2.llm, UNIT_MESSAGES, unitCfg({ maxRunsPerHour: 1000 }));
  assert.equal(r2.outcome, "ok");
  assert.equal(r2.record.counts.written.memory, 0);
  assert.equal(r2.record.counts.dropped["INVALID_ITEM"], 1);
  assert.equal(r2.record.counts.dropped["EVIDENCE_MISMATCH"], 1);
  assert.equal(fs.existsSync(path.join(env2.identityDir, "candidates.jsonl")), false);

  // soul candidate allowed by kinds enters the review inbox as open
  const envSoul = unitFixture(t);
  const fakeSoul = makeFakeLlm([{ chunks: okChunks(modelOutput([soulItem()])) }]);
  const rSoul = await runUnit(envSoul, fakeSoul.llm, UNIT_MESSAGES, unitCfg({ kinds: ["soul"] }));
  assert.equal(rSoul.outcome, "ok");
  const soulOpen = await listCandidates(envSoul.identityDir);
  assert.equal(soulOpen.length, 1);
  assert.equal(soulOpen[0]!.kind, "soul");
  assert.equal(fs.existsSync(path.join(envSoul.identityDir, "soul")), false);
  assert.equal(
    fs.readFileSync(path.join(envSoul.identityDir, "persona", "00-base.md"), "utf8"),
    "# Nova\nPERSONA-BODY-SECRET\n"
  );

  // definition candidates go to the definition-proposal inbox, never to candidates or persona
  const env3 = unitFixture(t);
  const defOutput = modelOutput([definitionItem()]);
  const fake3 = makeFakeLlm([{ chunks: okChunks(defOutput) }]);
  const r3 = await runUnit(env3, fake3.llm, UNIT_MESSAGES, unitCfg({ kinds: ["definition"] }));
  assert.equal(r3.outcome, "ok");
  assert.deepEqual(await listCandidates(env3.identityDir), []);
  const proposals = loadDefinitionProposals(env3.identityDir);
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0]!.status, "open");
  assert.equal(proposals[0]!.text, "你是只给结论的助手。");
  assert.equal(
    fs.readFileSync(path.join(env3.identityDir, "persona", "00-base.md"), "utf8"),
    "# Nova\nPERSONA-BODY-SECRET\n"
  );
  assert.equal(fs.existsSync(path.join(env3.identityDir, "definition.md")), false);
  // definition rejected when not enabled in kinds
  const env4 = unitFixture(t);
  const fake4 = makeFakeLlm([{ chunks: okChunks(defOutput) }]);
  const r4 = await runUnit(env4, fake4.llm, UNIT_MESSAGES, unitCfg({ kinds: ["memory"] }));
  assert.equal(r4.outcome, "ok");
  assert.equal(r4.record.counts.dropped["KIND_FILTERED"], 1);
  assert.equal(loadDefinitionProposals(env4.identityDir).length, 0);
  assert.deepEqual(await listCandidates(env4.identityDir), []);
});

// ---------------------------------------------------------------------------
// Adapter harness (fake Cordis context + fake ctx.llm)
// ---------------------------------------------------------------------------

interface DistillCtx extends HostContextLike {
  emit(event: string, ...args: unknown[]): Promise<void>;
  dispose(): void;
  injectRequests: string[][];
}

function makeDistillCtx(options: { llm?: unknown; directLlm?: boolean } = {}): DistillCtx {
  const handlers = new Map<string, Set<(...args: unknown[]) => unknown>>();
  const cleanups: Array<() => void> = [];
  const injectRequests: string[][] = [];
  const ctx: DistillCtx = {
    injectRequests,
    effect(callback) {
      const cleanup = callback();
      if (typeof cleanup === "function") cleanups.push(cleanup);
      return cleanup;
    },
    on(event, listener) {
      let set = handlers.get(event);
      if (!set) {
        set = new Set();
        handlers.set(event, set);
      }
      set.add(listener);
      return () => {
        set!.delete(listener);
      };
    },
    inject(services, callback) {
      injectRequests.push([...services]);
      const sub: Record<string, unknown> = {};
      if (services.includes("llm") && options.llm !== undefined) sub["llm"] = options.llm;
      try {
        callback(sub);
      } catch {
        /* optional services */
      }
      return () => {};
    },
    async emit(event, ...args) {
      const set = handlers.get(event);
      if (!set) return;
      for (const listener of [...set]) await listener(...args);
    },
    dispose() {
      for (const set of handlers.values()) set.clear();
      for (const cleanup of cleanups.splice(0).reverse()) cleanup();
      handlers.clear();
    },
  };
  if (options.directLlm !== false) {
    (ctx as unknown as Record<string, unknown>)["llm"] = options.llm;
  }
  return ctx;
}

function pluginConfig(env: UnitEnv, distill?: Record<string, unknown>): AgentIdentityPluginConfig {
  return {
    identityDir: env.identityDir,
    stateDir: env.stateDir,
    newSessionSelector: false,
    ...(distill !== undefined ? { distill: normalizeDistillConfig(distill) } : {}),
  };
}

function adapterMessages(): unknown[] {
  return [
    wakeMessage("# Wake — Nova\nWAKE-BODY-SECRET"),
    human(HUMAN_A),
    assistant(ASSISTANT_A),
    human(HUMAN_B),
  ];
}

interface FakeAgent {
  id: string;
  status: string;
  session: { id: string; deriveMessages: () => readonly unknown[] };
  inject(message: unknown): void;
}

function makeFakeAgent(agentId: string, sessionId: string, messages: unknown[]): { agent: FakeAgent; injected: unknown[] } {
  const injected: unknown[] = [];
  const session = { id: sessionId, deriveMessages: () => messages };
  const agent: FakeAgent = {
    id: agentId,
    status: "idle",
    session,
    inject(message: unknown): void {
      injected.push(message);
    },
  };
  return { agent, injected };
}

async function registerAgent(
  ctx: DistillCtx,
  agent: FakeAgent,
  source: "startup" | "resume" = "startup"
): Promise<void> {
  await ctx.emit("agent/created", { agent, source });
}

function captureWarnings(t: TestContext): string[] {
  const warns: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warns.push(args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" "));
  };
  t.after(() => {
    console.warn = original;
  });
  return warns;
}

function auditOutcomes(stateDir: string): Array<{ outcome: string; reason?: string }> {
  return readDistillAuditLog(stateDir).map((r: DistillAuditRecord) => ({ outcome: r.outcome, ...(r.reason ? { reason: r.reason } : {}) }));
}

// ---------------------------------------------------------------------------
// B-1 / B-2: default off is a hard no-op
// ---------------------------------------------------------------------------

test("B-1/B-2: default off never touches ctx.llm, never injects llm, never writes distill files or accepts anything", async (t) => {
  const env = unitFixture(t);
  const fake = makeFakeLlm([{ chunks: okChunks("{}") }]);
  const ctx = makeDistillCtx({ llm: fake.llm });
  apply(ctx, pluginConfig(env)); // distill omitted → default off
  t.after(() => ctx.dispose());

  const messages = adapterMessages();
  const { agent } = makeFakeAgent("agent-1", "session-1", messages);
  await registerAgent(ctx, agent);
  const identityBefore = snapshotTree(env.identityDir);
  await ctx.emit("agent/status", { agent, status: "idle" });
  await sleep(40);
  assert.equal(fake.state.prepareCalls.length, 0, "default off must not call prepareCall");
  assert.equal(fake.state.streams, 0);
  assert.equal(ctx.injectRequests.filter((s) => s.includes("llm")).length, 0, "default off must not inject llm");
  assert.equal(fs.existsSync(path.join(env.stateDir, DISTILL_LOG_FILENAME)), false);
  assert.equal(fs.existsSync(path.join(env.stateDir, DISTILL_CURSORS_FILENAME)), false);
  assert.deepEqual(snapshotTree(env.identityDir), identityBefore);
  ctx.dispose();

  // explicit mode:"off" with a route configured: still zero LLM work and zero writes
  const env2 = unitFixture(t);
  const fake2 = makeFakeLlm([{ chunks: okChunks("{}") }]);
  const ctx2 = makeDistillCtx({ llm: fake2.llm });
  apply(ctx2, pluginConfig(env2, { mode: "off" }));
  t.after(() => ctx2.dispose());
  const messages2 = adapterMessages();
  const { agent: agent2 } = makeFakeAgent("agent-1", "session-1", messages2);
  await registerAgent(ctx2, agent2);
  const identityBefore2 = snapshotTree(env2.identityDir);
  await ctx2.emit("agent/status", { agent: agent2, status: "idle" });
  await ctx2.emit("agent/status", { agent: agent2, status: "idle" });
  await sleep(40);
  assert.equal(fake2.state.prepareCalls.length, 0);
  assert.equal(ctx2.injectRequests.filter((s) => s.includes("llm")).length, 0);
  assert.equal(fs.existsSync(path.join(env2.stateDir, DISTILL_LOG_FILENAME)), false);
  assert.equal(fs.existsSync(path.join(env2.stateDir, DISTILL_CURSORS_FILENAME)), false);
  assert.deepEqual(snapshotTree(env2.identityDir), identityBefore2);
});

// ---------------------------------------------------------------------------
// B-1 / B-2 / B-5: adapter idle closed loop — inbox only
// ---------------------------------------------------------------------------

test("B-1/B-2/B-5: idle triggers one sanitised run into the review inbox; repeat idle is a cursor skip; new input runs again", async (t) => {
  const env = unitFixture(t);
  const output1 = modelOutput([memoryItem("先给结论再给理由", "m1", "用户喜欢先听结论再听理由")]);
  const output2 = modelOutput([memoryItem("以后代码都用 TypeScript", "m4", "用户偏好用 TypeScript 写代码")]);
  const fake = makeFakeLlm([{ chunks: okChunks(output1) }, { chunks: okChunks(output2) }]);
  const ctx = makeDistillCtx({ llm: fake.llm });
  apply(
    ctx,
    pluginConfig(env, {
      mode: "idle",
      provider: "fake",
      model: "fake-model",
      idleDelayMs: 0,
      maxRunsPerHour: 10,
      maxRunsPerDay: 100,
    })
  );
  t.after(() => ctx.dispose());

  assert.equal(ctx.injectRequests.filter((s) => s.includes("llm")).length, 1);
  const messages = adapterMessages();
  const { agent, injected } = makeFakeAgent("agent-1", "session-1", messages);
  await registerAgent(ctx, agent);
  assert.equal(injected.length, 1, "Phase A wake still injected on startup");
  const identityBefore = snapshotTree(env.identityDir);

  await ctx.emit("agent/status", { agent, status: "idle" });
  await waitFor(() => {
    const log = readDistillAuditLog(env.stateDir);
    return log.length === 1 && log[0]!.outcome === "ok";
  }, 3000, "first distillation ok");
  assert.equal(fake.state.prepareCalls.length, 1);
  assert.equal(fake.state.streams, 1);

  // prompt material: sanitised, [mN] ids from the original messages array, no wake / persona / handoff
  const streamOptions = fake.state.streamOptions[0]!;
  assert.equal(streamOptions["system"], DISTILL_SYSTEM_PROMPT);
  const promptMessages = streamOptions["messages"] as Array<{ content: Array<{ text: string }> }>;
  const transcript = promptMessages[0]!.content[0]!.text;
  assert.ok(transcript.includes("[m1 user] " + HUMAN_A));
  assert.ok(transcript.includes("[m2 assistant] " + ASSISTANT_A));
  assert.ok(transcript.includes("[m3 user] " + HUMAN_B));
  for (const secret of ["WAKE-BODY-SECRET", "PERSONA-BODY-SECRET", "HANDOFF-ONLY-SECRET", "agent-identity"]) {
    assert.equal(transcript.includes(secret), false, `prompt leaked ${secret}`);
  }
  const route = fake.state.prepareCalls[0]!.route;
  assert.deepEqual(route, { provider: "fake", model: "fake-model", maxTokens: 1500 });

  // only the review inbox changed inside the identity dir
  const open = await listCandidates(env.identityDir);
  assert.equal(open.length, 1);
  assert.equal(open[0]!.kind, "memory");
  assert.equal(open[0]!.status, "open");
  assert.equal(open[0]!.author, "agent");
  assert.equal(open[0]!.origin, "distill");
  assert.equal(open[0]!.origin_session, "session-1");
  assert.equal(open[0]!.text, "用户喜欢先听结论再听理由");
  assert.equal(open[0]!.evidence[0]!.quote, "先给结论再给理由");
  assert.equal(open[0]!.evidence[0]!.ref, "m1");
  const identityAfter = snapshotTree(env.identityDir);
  assert.deepEqual(Object.keys(identityAfter).sort(), [...Object.keys(identityBefore), "candidates.jsonl"].sort());
  assert.equal(identityAfter["persona/00-base.md"], identityBefore["persona/00-base.md"]);
  assert.equal(identityAfter["handoff.md"], identityBefore["handoff.md"]);
  assert.equal(fs.existsSync(path.join(env.identityDir, "soul")), false);
  assert.equal(fs.existsSync(path.join(env.identityDir, "definition-proposals.jsonl")), false);
  const rawLog = fs.readFileSync(path.join(env.stateDir, DISTILL_LOG_FILENAME), "utf8");
  for (const secret of ["先给结论", "PERSONA-BODY-SECRET", "WAKE-BODY-SECRET", env.root]) {
    assert.equal(rawLog.includes(secret), false, `audit log leaked ${secret}`);
  }

  // repeat idle without new human input → cursor skip, no second model call
  await sleep(25);
  await ctx.emit("agent/status", { agent, status: "idle" });
  await waitFor(() => readDistillAuditLog(env.stateDir).length === 2, 3000, "second run recorded");
  const log2 = readDistillAuditLog(env.stateDir);
  assert.equal(log2[1]!.outcome, "skipped");
  assert.equal(log2[1]!.reason, "no_new_input");
  assert.equal(fake.state.prepareCalls.length, 1);

  // new human message → runs again, new [mN] id (m4) is cited and accepted into the inbox
  messages.push(human("以后代码都用 TypeScript。"));
  await sleep(25);
  await ctx.emit("agent/status", { agent, status: "idle" });
  await waitFor(() => {
    const log = readDistillAuditLog(env.stateDir);
    return log.length === 3 && log[2]!.outcome === "ok";
  }, 3000, "third run ok");
  assert.equal(fake.state.prepareCalls.length, 2);
  const open2 = await listCandidates(env.identityDir);
  assert.equal(open2.length, 2);
  const transcript2 = (fake.state.streamOptions[1]!["messages"] as Array<{ content: Array<{ text: string }> }>)[0]!
    .content[0]!.text;
  assert.ok(transcript2.includes("[m4 user] 以后代码都用 TypeScript。"));
  assert.equal(injected.length, 1, "distillation never injects messages");
});

// ---------------------------------------------------------------------------
// B-1 / B-4: debounce, running abort, recovery, and flag release
// ---------------------------------------------------------------------------

test("B-1/B-4: running cancels a pending debounce and aborts an in-flight run; the next idle runs again", async (t) => {
  const env = unitFixture(t);
  const output = modelOutput([memoryItem("先给结论再给理由", "m1", "用户喜欢先听结论再听理由")]);
  const fake = makeFakeLlm([{ hang: true }, { chunks: okChunks(output) }]);
  const ctx = makeDistillCtx({ llm: fake.llm });
  apply(
    ctx,
    pluginConfig(env, {
      mode: "idle",
      provider: "fake",
      model: "fake-model",
      idleDelayMs: 60,
      timeoutMs: 5000,
      maxRunsPerHour: 10,
      maxRunsPerDay: 100,
    })
  );
  t.after(() => ctx.dispose());
  const messages = adapterMessages();
  const { agent } = makeFakeAgent("agent-1", "session-1", messages);
  await registerAgent(ctx, agent);

  // idle → debounce pending; running before the delay cancels it
  await ctx.emit("agent/status", { agent, status: "idle" });
  await sleep(15);
  assert.equal(fake.state.prepareCalls.length, 0, "debounce must delay the run");
  await ctx.emit("agent/status", { agent, status: "running" });
  await sleep(90);
  assert.equal(fake.state.prepareCalls.length, 0, "running must cancel the pending timer");
  assert.equal(fs.existsSync(path.join(env.stateDir, DISTILL_LOG_FILENAME)), false);

  // idle → real hanging run; running aborts it and records aborted/running
  await ctx.emit("agent/status", { agent, status: "idle" });
  await waitFor(() => fake.state.streams === 1, 3000, "hanging adapter run");
  await ctx.emit("agent/status", { agent, status: "running" });
  await waitFor(() => {
    const log = readDistillAuditLog(env.stateDir);
    return log.length === 1 && log[0]!.outcome === "aborted" && log[0]!.reason === "running";
  }, 3000, "aborted run recorded");
  assert.equal(fake.state.signals[0]!.aborted, true);
  assert.equal((await listCandidates(env.identityDir)).length, 0);
  assert.equal(fs.existsSync(path.join(env.stateDir, DISTILL_CURSORS_FILENAME)), false);

  // the in-flight flag is released: next idle starts a fresh run that succeeds
  await sleep(25);
  await ctx.emit("agent/status", { agent, status: "idle" });
  await waitFor(() => {
    const log = readDistillAuditLog(env.stateDir);
    return log.length === 2 && log[1]!.outcome === "ok";
  }, 3000, "recovery run ok");
  assert.equal(fake.state.prepareCalls.length, 2);
  assert.equal(fake.state.streams, 2);
  assert.equal((await listCandidates(env.identityDir)).length, 1);
});

// ---------------------------------------------------------------------------
// B-4: agent/disposed and session/disposed abort and stop scheduling
// ---------------------------------------------------------------------------

test("B-4: agent/disposed and session/disposed abort in-flight runs with reason disposed and stop scheduling", async (t) => {
  const env = unitFixture(t);
  const fake = makeFakeLlm([{ hang: true }, { hang: true }]);
  const ctx = makeDistillCtx({ llm: fake.llm });
  apply(
    ctx,
    pluginConfig(env, {
      mode: "idle",
      provider: "fake",
      model: "fake-model",
      idleDelayMs: 0,
      timeoutMs: 5000,
      maxRunsPerHour: 10,
      maxRunsPerDay: 100,
    })
  );
  t.after(() => ctx.dispose());

  const messages1 = adapterMessages();
  const { agent: agent1 } = makeFakeAgent("agent-1", "session-1", messages1);
  await registerAgent(ctx, agent1);
  await ctx.emit("agent/status", { agent: agent1, status: "idle" });
  await waitFor(() => fake.state.streams === 1, 3000, "agent1 hanging run");
  await ctx.emit("agent/disposed", { agent: agent1 });
  await waitFor(() => {
    const log = readDistillAuditLog(env.stateDir);
    return log.length === 1 && log[0]!.outcome === "aborted" && log[0]!.reason === "disposed";
  }, 3000, "agent/disposed abort recorded");
  assert.equal(fake.state.signals[0]!.aborted, true);
  assert.equal((await listCandidates(env.identityDir)).length, 0);

  // disposed agent is never scheduled again
  await sleep(25);
  await ctx.emit("agent/status", { agent: agent1, status: "idle" });
  await sleep(60);
  assert.equal(fake.state.prepareCalls.length, 1);

  // second agent: session/disposed aborts an in-flight run too
  const messages2 = adapterMessages();
  const { agent: agent2 } = makeFakeAgent("agent-2", "session-2", messages2);
  await registerAgent(ctx, agent2);
  await ctx.emit("agent/status", { agent: agent2, status: "idle" });
  await waitFor(() => fake.state.streams === 2, 3000, "agent2 hanging run");
  await ctx.emit("session/disposed", { session: agent2.session });
  await waitFor(() => {
    const log = readDistillAuditLog(env.stateDir);
    return log.length === 2 && log[1]!.outcome === "aborted" && log[1]!.reason === "disposed";
  }, 3000, "session/disposed abort recorded");
  assert.equal(fake.state.signals[1]!.aborted, true);
  assert.equal((await listCandidates(env.identityDir)).length, 0);

  await sleep(25);
  await ctx.emit("agent/status", { agent: agent2, status: "idle" });
  await sleep(60);
  assert.equal(fake.state.prepareCalls.length, 2);
});

// ---------------------------------------------------------------------------
// B-4: plugin dispose aborts in-flight runs and removes listeners
// ---------------------------------------------------------------------------

test("B-4: plugin dispose aborts in-flight distillation with reason disposed and stops all timers", async (t) => {
  const env = unitFixture(t);
  const fake = makeFakeLlm([{ hang: true }]);
  const ctx = makeDistillCtx({ llm: fake.llm });
  apply(
    ctx,
    pluginConfig(env, {
      mode: "idle",
      provider: "fake",
      model: "fake-model",
      idleDelayMs: 0,
      timeoutMs: 5000,
      maxRunsPerHour: 10,
      maxRunsPerDay: 100,
    })
  );
  const messages = adapterMessages();
  const { agent } = makeFakeAgent("agent-1", "session-1", messages);
  await registerAgent(ctx, agent);
  await ctx.emit("agent/status", { agent, status: "idle" });
  await waitFor(() => fake.state.streams === 1, 3000, "hanging run before plugin dispose");

  ctx.dispose();
  await waitFor(() => {
    const log = readDistillAuditLog(env.stateDir);
    return log.length === 1 && log[0]!.outcome === "aborted" && log[0]!.reason === "disposed";
  }, 3000, "plugin dispose abort recorded");
  assert.equal(fake.state.signals[0]!.aborted, true);
  assert.equal((await listCandidates(env.identityDir)).length, 0);
  assert.equal(fs.existsSync(path.join(env.stateDir, DISTILL_CURSORS_FILENAME)), false);

  // listeners are gone: status events after dispose do nothing
  await ctx.emit("agent/status", { agent, status: "idle" });
  await sleep(60);
  assert.equal(fake.state.prepareCalls.length, 1);
});

// ---------------------------------------------------------------------------
// B-4: no_llm warns once; private llm injection; failures absorbed and recoverable
// ---------------------------------------------------------------------------

test("B-4: missing llm skips with no_llm and warns exactly once across repeated idle events", async (t) => {
  const env = unitFixture(t);
  const ctx = makeDistillCtx({});
  const warns = captureWarnings(t);
  apply(
    ctx,
    pluginConfig(env, {
      mode: "idle",
      provider: "fake",
      model: "fake-model",
      idleDelayMs: 0,
      timeoutMs: 1000,
      maxRunsPerHour: 10,
      maxRunsPerDay: 100,
    })
  );
  t.after(() => ctx.dispose());
  const messages = adapterMessages();
  const { agent } = makeFakeAgent("agent-1", "session-1", messages);
  await registerAgent(ctx, agent);

  await ctx.emit("agent/status", { agent, status: "idle" });
  await waitFor(() => {
    const log = readDistillAuditLog(env.stateDir);
    return log.length === 1 && log[0]!.outcome === "skipped" && log[0]!.reason === "no_llm";
  }, 3000, "first no_llm run");
  await sleep(25);
  await ctx.emit("agent/status", { agent, status: "idle" });
  await waitFor(() => {
    const log = readDistillAuditLog(env.stateDir);
    return log.length === 2 && log[1]!.outcome === "skipped" && log[1]!.reason === "no_llm";
  }, 3000, "second no_llm run");
  await sleep(25);
  const noLlmWarns = warns.filter((w) => w.includes("distill skipped (no_llm)"));
  assert.equal(noLlmWarns.length, 1, `expected exactly one no_llm warning, got: ${JSON.stringify(noLlmWarns)}`);
  assert.equal((await listCandidates(env.identityDir)).length, 0);
  assert.equal(fs.existsSync(path.join(env.stateDir, DISTILL_CURSORS_FILENAME)), false);
});

test("B-1/B-6: llm is reached only through private ctx.inject([\"llm\"]); stream failures are absorbed and the next idle recovers", async (t) => {
  const env = unitFixture(t);
  const output = modelOutput([memoryItem("先给结论再给理由", "m1", "用户喜欢先听结论再听理由")]);
  const fake = makeFakeLlm([
    {
      chunks: [{ type: "text-delta", index: 0, text: "partial-output-SECRET" }],
      streamError: Object.assign(new Error("net down"), { code: "NETWORK_DOWN" }),
    },
    { chunks: okChunks(output) },
  ]);
  const ctx = makeDistillCtx({ llm: fake.llm, directLlm: false });
  assert.equal(ctx.llm, undefined, "ctx.llm is intentionally absent");
  apply(
    ctx,
    pluginConfig(env, {
      mode: "idle",
      provider: "fake",
      model: "fake-model",
      idleDelayMs: 0,
      timeoutMs: 5000,
      maxRunsPerHour: 10,
      maxRunsPerDay: 100,
    })
  );
  t.after(() => ctx.dispose());
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
  });

  const messages = adapterMessages();
  const { agent } = makeFakeAgent("agent-1", "session-1", messages);
  await registerAgent(ctx, agent);

  await ctx.emit("agent/status", { agent, status: "idle" });
  await waitFor(() => {
    const log = readDistillAuditLog(env.stateDir);
    return log.length === 1 && log[0]!.outcome === "skipped" && log[0]!.reason === "NETWORK_DOWN";
  }, 3000, "stream failure recorded");
  await sleep(25);
  assert.equal(fake.state.prepareCalls.length, 1);
  assert.equal(fs.existsSync(path.join(env.identityDir, "candidates.jsonl")), false);
  const rawLog = fs.readFileSync(path.join(env.stateDir, DISTILL_LOG_FILENAME), "utf8");
  assert.equal(rawLog.includes("partial-output-SECRET"), false);
  assert.equal(fs.existsSync(path.join(env.stateDir, DISTILL_CURSORS_FILENAME)), false);

  // next idle (new attempt; cursor was not advanced on skip) recovers
  await ctx.emit("agent/status", { agent, status: "idle" });
  await waitFor(() => {
    const log = readDistillAuditLog(env.stateDir);
    return log.length === 2 && log[1]!.outcome === "ok";
  }, 3000, "recovered run ok");
  await sleep(25);
  assert.equal(fake.state.prepareCalls.length, 2);
  assert.equal((await listCandidates(env.identityDir)).length, 1);
  assert.equal(ctx.injectRequests.filter((s) => s.includes("llm")).length, 1);
  assert.deepEqual(
    auditOutcomes(env.stateDir).map((r) => `${r.outcome}:${r.reason ?? ""}`),
    ["skipped:NETWORK_DOWN", "ok:"]
  );
  assert.equal(unhandled.length, 0);
});
