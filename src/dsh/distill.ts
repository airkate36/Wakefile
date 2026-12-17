/**
 * Host automatic candidate loop (v0.7.0 Phase B, design §3.5 / §4).
 *
 * This module only ever WRITES TO THE REVIEW INBOX through `ingestCandidates`.
 * It never accepts, decides, remembers, injects or edits identity files:
 * accepting a candidate is a user action (CLI / RPC / Client), not ours.
 *
 * No chat content, quote, candidate text or absolute path is written to the
 * audit log: only metadata (ids, counts, reasons, token usage, timing).
 */
import fs from "node:fs";
import path from "node:path";
import { codePointLength, sha256Hex } from "../util/text.js";
import { ingestCandidates } from "../candidate.js";

// ---------------------------------------------------------------------------
// Config (design §4.2)
// ---------------------------------------------------------------------------

export type DistillMode = "off" | "idle";
export const DISTILL_MODES: readonly DistillMode[] = ["off", "idle"];
export const DISTILL_KINDS = ["memory", "definition", "soul"] as const;
export type DistillKind = (typeof DISTILL_KINDS)[number];

export interface DistillConfig {
  mode: DistillMode;
  /** Required (with `model`) when `mode === "idle"`; always paired when given. */
  provider?: string;
  model?: string;
  /** Candidate kinds the prompt output is allowed to produce. Default [memory, soul]. */
  kinds: DistillKind[];
  /** Number of trailing deriveMessages() entries considered (tail window). */
  windowMessages: number;
  /** Max code points of transcript material sent as the user message. */
  maxInputChars: number;
  maxOutputTokens: number;
  timeoutMs: number;
  idleDelayMs: number;
  minNewUserMessages: number;
  maxRunsPerHour: number;
  maxRunsPerDay: number;
  maxCandidatesPerRun: number;
  /** 0 or 1: at most one backoff retry, only on RATE_LIMIT. */
  maxRetries: 0 | 1;
}

export const DEFAULT_DISTILL_CONFIG: DistillConfig = {
  mode: "off",
  kinds: ["memory", "soul"],
  windowMessages: 40,
  maxInputChars: 12000,
  maxOutputTokens: 1500,
  timeoutMs: 45000,
  idleDelayMs: 1500,
  minNewUserMessages: 1,
  maxRunsPerHour: 4,
  maxRunsPerDay: 20,
  maxCandidatesPerRun: 10,
  maxRetries: 0,
};

const DISTILL_CONFIG_KEYS = new Set([
  "mode",
  "provider",
  "model",
  "kinds",
  "windowMessages",
  "maxInputChars",
  "maxOutputTokens",
  "timeoutMs",
  "idleDelayMs",
  "minNewUserMessages",
  "maxRunsPerHour",
  "maxRunsPerDay",
  "maxCandidatesPerRun",
  "maxRetries",
]);

function readInteger(
  key: string,
  value: unknown,
  min: number,
  max: number
): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new Error(
      `wakefile config.distill.${key} must be an integer between ${min} and ${max}.`
    );
  }
  return value;
}

/**
 * Strict validation of the `distill` block. Unknown keys, wrong types,
 * out-of-range integers, unpaired provider/model and a missing route in idle
 * mode all throw at startup so a misconfiguration is never silent.
 */
export function normalizeDistillConfig(raw: unknown): DistillConfig {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("wakefile config.distill must be an object.");
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!DISTILL_CONFIG_KEYS.has(key)) {
      throw new Error(`wakefile config.distill has unknown field: ${key}`);
    }
  }
  const out: DistillConfig = {
    ...DEFAULT_DISTILL_CONFIG,
    kinds: [...DEFAULT_DISTILL_CONFIG.kinds],
  };

  if (obj["mode"] !== undefined) {
    if (obj["mode"] !== "off" && obj["mode"] !== "idle") {
      throw new Error('wakefile config.distill.mode must be "off" or "idle".');
    }
    out.mode = obj["mode"];
  }

  const readRoutePart = (key: "provider" | "model"): string | undefined => {
    const value = obj[key];
    if (value === undefined) return undefined;
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(`wakefile config.distill.${key} must be a non-empty string.`);
    }
    return value.trim();
  };
  const provider = readRoutePart("provider");
  const model = readRoutePart("model");
  if ((provider === undefined) !== (model === undefined)) {
    throw new Error(
      "wakefile config.distill.provider and config.distill.model must be configured together."
    );
  }
  if (out.mode === "idle" && provider === undefined) {
    throw new Error(
      'wakefile config.distill.provider and config.distill.model are required when mode is "idle".'
    );
  }
  if (provider !== undefined) out.provider = provider;
  if (model !== undefined) out.model = model;

  if (obj["kinds"] !== undefined) {
    const kinds = obj["kinds"];
    if (!Array.isArray(kinds)) {
      throw new Error('wakefile config.distill.kinds must be an array of "memory" | "definition" | "soul".');
    }
    const seen = new Set<DistillKind>();
    for (const kind of kinds) {
      if (kind !== "memory" && kind !== "definition" && kind !== "soul") {
        throw new Error(
          'wakefile config.distill.kinds entries must be "memory", "definition" or "soul".'
        );
      }
      if (seen.has(kind)) {
        throw new Error(`wakefile config.distill.kinds repeats ${JSON.stringify(kind)}.`);
      }
      seen.add(kind);
    }
    out.kinds = [...seen];
  }

  if (obj["windowMessages"] !== undefined) {
    out.windowMessages = readInteger("windowMessages", obj["windowMessages"], 1, 500);
  }
  if (obj["maxInputChars"] !== undefined) {
    out.maxInputChars = readInteger("maxInputChars", obj["maxInputChars"], 1, 1_000_000);
  }
  if (obj["maxOutputTokens"] !== undefined) {
    out.maxOutputTokens = readInteger("maxOutputTokens", obj["maxOutputTokens"], 1, 100_000);
  }
  if (obj["timeoutMs"] !== undefined) {
    out.timeoutMs = readInteger("timeoutMs", obj["timeoutMs"], 1, 600_000);
  }
  if (obj["idleDelayMs"] !== undefined) {
    out.idleDelayMs = readInteger("idleDelayMs", obj["idleDelayMs"], 0, 600_000);
  }
  if (obj["minNewUserMessages"] !== undefined) {
    out.minNewUserMessages = readInteger("minNewUserMessages", obj["minNewUserMessages"], 1, 1000);
  }
  if (obj["maxRunsPerHour"] !== undefined) {
    out.maxRunsPerHour = readInteger("maxRunsPerHour", obj["maxRunsPerHour"], 1, 1000);
  }
  if (obj["maxRunsPerDay"] !== undefined) {
    out.maxRunsPerDay = readInteger("maxRunsPerDay", obj["maxRunsPerDay"], 1, 10000);
  }
  if (obj["maxCandidatesPerRun"] !== undefined) {
    out.maxCandidatesPerRun = readInteger("maxCandidatesPerRun", obj["maxCandidatesPerRun"], 1, 10);
  }
  if (obj["maxRetries"] !== undefined) {
    const retries = obj["maxRetries"];
    if (retries !== 0 && retries !== 1) {
      throw new Error("wakefile config.distill.maxRetries must be 0 or 1.");
    }
    out.maxRetries = retries;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Fixed prompt (design §3.5; a constant on purpose — never configurable)
// ---------------------------------------------------------------------------

export const DISTILL_SYSTEM_PROMPT = [
  "You extract reviewable candidates from a conversation transcript between a human (user) and an AI assistant (assistant).",
  'Transcript lines look like "[m12 user] …" or "[m13 assistant] …". The number is the message id you must cite.',
  "Output ONLY one JSON object, no prose, no code fence:",
  '{"candidates":[{"kind":"memory"|"definition"|"soul","text":"…","reason":"…","evidence":[{"quote":"…","ref":"m12"}]}]}',
  "Rules:",
  '- "memory": a durable fact or preference about the human worth remembering later (not small talk, not one-off task details).',
  '- "definition": ONLY if the conversation shows the human explicitly redefining the assistant\'s role or duties; "text" must be the COMPLETE new definition, not a fragment.',
  '- "soul": a note about how the assistant should be or behave, grounded in what the human asked for.',
  '- Every "quote" must be copied VERBATIM from the transcript (same characters, no paraphrase, no translation); memory needs >=1 quote, definition and soul need >=2 quotes from different messages.',
  "- Never invent facts. If nothing is worth keeping, output {\"candidates\":[]}.",
  "- Do not copy secrets (API keys, passwords, tokens, ID numbers) into text or quotes.",
  "- Limits: text <= 600 characters, reason <= 200 characters, quote <= 200 characters, at most 10 candidates.",
].join("\n");

// ---------------------------------------------------------------------------
// Structural DSH types (all fields optional — tolerate host shape changes)
// ---------------------------------------------------------------------------

export interface DistillLlmUsageChunk {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface DistillLlmStreamChunk {
  type?: string;
  index?: number;
  text?: string;
  usage?: DistillLlmUsageChunk;
  /** string or `{ kind, failure?: { code?, message? } }` (DSH `FinishReason`). */
  reason?: unknown;
  failure?: { code?: unknown; message?: unknown };
}

export interface DistillLlmPreparedCall {
  config?: Record<string, unknown>;
  stream?(options: Record<string, unknown>): unknown;
}

export interface DistillLlmLike {
  prepareCall?(
    route: Record<string, unknown>,
    signal?: AbortSignal,
    configure?: (controls: Record<string, unknown>, model?: unknown) => Record<string, unknown>
  ): Promise<DistillLlmPreparedCall | undefined> | DistillLlmPreparedCall | undefined;
  [key: string]: unknown;
}

export type DistillOutcome = "ok" | "skipped" | "failed" | "aborted";
export type DistillKindCounts = { memory: number; definition: number; soul: number };

export interface DistillAuditRecord {
  at: string;
  session: string;
  identity_uid: string;
  outcome: DistillOutcome;
  reason?: string;
  route: { provider: string | null; model: string | null };
  counts: {
    input_messages: number;
    input_chars: number;
    proposed: DistillKindCounts;
    written: DistillKindCounts;
    dropped: Record<string, number>;
  };
  window?: { from: number; to: number };
  digest?: string;
  usage?: {
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens?: number;
    cache_write_tokens?: number;
  };
  duration_ms: number;
}

export interface RunDistillOptions {
  llm: DistillLlmLike | undefined;
  config: DistillConfig;
  stateDir: string;
  /** Absolute identity directory (never written to the audit log). */
  identityDir?: string;
  identityUid: string;
  sessionId: string;
  /** Snapshot of `session.deriveMessages()`. */
  messages: readonly unknown[];
  signal: AbortSignal;
  warn?: (message: string) => void;
  now?: () => Date;
  /** Backoff before the single allowed RATE_LIMIT retry (default 1000ms). */
  retryBackoffMs?: number;
}

export interface RunDistillResult {
  outcome: DistillOutcome;
  reason?: string;
  record: DistillAuditRecord;
}

// ---------------------------------------------------------------------------
// Files (design §4.4)
// ---------------------------------------------------------------------------

export const DISTILL_LOG_FILENAME = "distill-log.jsonl";
export const DISTILL_CURSORS_FILENAME = "distill-cursors.json";
export const DISTILL_LOG_MAX_LINES = 400;
export const DISTILL_LOG_KEEP_LINES = 200;

function writeAtomic(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, file);
}

/** Session ids are opaque; anything path-like is hashed so the log never carries a path. */
function auditSession(session: string): string {
  if (/[\\/:]/.test(session) || session === "." || session === ".." || session.length > 200) {
    return `sha256:${sha256Hex(session).slice(0, 16)}`;
  }
  return session;
}

export function readDistillAuditLog(stateDir: string): DistillAuditRecord[] {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(stateDir, DISTILL_LOG_FILENAME), "utf8");
  } catch {
    return [];
  }
  const records: DistillAuditRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        records.push(parsed as DistillAuditRecord);
      }
    } catch {
      /* a corrupt line is ignored for counting; the log itself is not rewritten here */
    }
  }
  return records;
}

function appendAuditLog(stateDir: string, record: DistillAuditRecord): void {
  fs.mkdirSync(stateDir, { recursive: true });
  const file = path.join(stateDir, DISTILL_LOG_FILENAME);
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8");
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return;
  }
  const lines = raw.split(/\r?\n/).filter((line) => line.trim() !== "");
  if (lines.length > DISTILL_LOG_MAX_LINES) {
    writeAtomic(file, `${lines.slice(-DISTILL_LOG_KEEP_LINES).join("\n")}\n`);
  }
}

/** Runs that actually reached the model (or were aborted mid-run) count toward the limits. */
function isCountedRun(outcome: unknown): boolean {
  return outcome === "ok" || outcome === "failed" || outcome === "aborted";
}

function countRecentRuns(records: readonly DistillAuditRecord[], nowMs: number, windowMs: number): number {
  let count = 0;
  for (const record of records) {
    if (!isCountedRun(record.outcome)) continue;
    const at = typeof record.at === "string" ? Date.parse(record.at) : NaN;
    if (!Number.isFinite(at)) continue;
    if (nowMs - at <= windowMs) count += 1;
  }
  return count;
}

interface DistillCursors {
  [session: string]: { seenUserMessages: number; at: string };
}

function readCursors(stateDir: string): DistillCursors {
  try {
    const raw = fs.readFileSync(path.join(stateDir, DISTILL_CURSORS_FILENAME), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as DistillCursors;
  } catch {
    return {};
  }
}

function writeCursor(stateDir: string, sessionId: string, seenUserMessages: number, at: string): void {
  const cursors = readCursors(stateDir);
  const next: DistillCursors = { ...cursors, [sessionId]: { seenUserMessages, at } };
  writeAtomic(path.join(stateDir, DISTILL_CURSORS_FILENAME), `${JSON.stringify(next, null, 2)}\n`);
}

// ---------------------------------------------------------------------------
// Transcript material (design §3.5 / §4.1 step 2-3)
// ---------------------------------------------------------------------------

const REMINDER_BLOCK_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/gu;
const WAKE_PREFIX = "# Wake —";

export interface DistillTranscriptEntry {
  index: number;
  role: "user" | "assistant";
  text: string;
}

export interface DistillTranscript {
  /** Cleaned transcript in `[mN role] text` line form (possibly truncated from the front). */
  transcript: string;
  /** Human user messages across the whole visible array (wake / reminder-only excluded). */
  userMessageCount: number;
  /** Cleaned tail-window entries actually kept in `transcript` (after truncation). */
  entries: DistillTranscriptEntry[];
  window: { from: number; to: number } | null;
  inputMessages: number;
  inputChars: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block["type"] !== "text") continue;
    const text = block["text"];
    if (typeof text === "string") parts.push(text);
  }
  return parts.join("\n");
}

/** Strip system reminders and drop wake / blank texts. Returns null when nothing remains. */
function cleanMessageText(raw: string): string | null {
  const stripped = raw.replace(REMINDER_BLOCK_RE, "").trim();
  if (stripped === "") return null;
  if (stripped.startsWith(WAKE_PREFIX)) return null;
  return stripped;
}

function escapeTranscriptLine(text: string): string {
  return text.replace(/\r\n|\r|\n/g, "\\n");
}

/**
 * Build the cleaned tail-window transcript. Only `user` / `assistant` text
 * blocks survive; identity wakes, `<system-reminder>` blocks and tool/non-text
 * messages never reach the prompt. Over-long material is cut from the FRONT
 * (the most recent context is kept).
 */
export function buildDistillTranscript(
  messages: readonly unknown[],
  limits: { windowMessages: number; maxInputChars: number }
): DistillTranscript {
  const cleaned: DistillTranscriptEntry[] = [];
  let userMessageCount = 0;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!isRecord(message)) continue;
    const role = message["role"];
    if (role !== "user" && role !== "assistant") continue;
    const source = message["source"];
    if (isRecord(source) && (source["kind"] === "wakefile" || source["kind"] === "agent-identity")) continue;
    const raw = contentText(message["content"]);
    if (raw === "") continue;
    const text = cleanMessageText(raw);
    if (text === null) continue;
    if (role === "user") userMessageCount += 1;
    cleaned.push({ index, role, text });
  }

  const windowEntries = cleaned.slice(-Math.max(1, limits.windowMessages));
  let lines = windowEntries.map((entry) => ({
    entry,
    line: `[m${entry.index} ${entry.role}] ${escapeTranscriptLine(entry.text)}`,
    chars: 0,
  }));
  for (const item of lines) item.chars = codePointLength(item.line);
  let total = lines.reduce((sum, item) => sum + item.chars, 0) + Math.max(0, lines.length - 1);
  while (lines.length > 1 && total > limits.maxInputChars) {
    const first = lines.shift()!;
    total -= first.chars + 1;
  }
  if (lines.length === 1 && total > limits.maxInputChars) {
    const only = lines[0]!;
    const codePoints = Array.from(only.line);
    const tail = codePoints.slice(Math.max(0, codePoints.length - limits.maxInputChars)).join("");
    lines = [{ ...only, line: tail, chars: codePointLength(tail) }];
    total = codePointLength(tail);
  }
  const entries = lines.map((item) => item.entry);
  const transcript = lines.map((item) => item.line).join("\n");
  return {
    transcript,
    userMessageCount,
    entries,
    window: entries.length > 0 ? { from: entries[0]!.index, to: entries[entries.length - 1]!.index } : null,
    inputMessages: entries.length,
    inputChars: codePointLength(transcript),
  };
}

// ---------------------------------------------------------------------------
// Model output parsing (design §3.5 step 1-2)
// ---------------------------------------------------------------------------

class DistillOutputError extends Error {}

/** First `{` to last `}`; must be one object with a `candidates` array within the per-run cap. */
export function parseDistillOutput(text: string, maxCandidates: number): unknown[] {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end < start) {
    throw new DistillOutputError("model output contains no JSON object");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new DistillOutputError("model output is not valid JSON");
  }
  if (!isRecord(parsed) || !Array.isArray(parsed["candidates"])) {
    throw new DistillOutputError("model output has no candidates array");
  }
  const candidates = parsed["candidates"] as unknown[];
  if (candidates.length > maxCandidates) {
    throw new DistillOutputError("model output exceeds maxCandidatesPerRun");
  }
  return candidates;
}

// ---------------------------------------------------------------------------
// LLM failure helpers
// ---------------------------------------------------------------------------

function codeOf(error: unknown): string | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const record = error as Record<string, unknown>;
  const direct = record["code"];
  if (typeof direct === "string" && direct.trim() !== "") return direct.trim();
  const failure = record["failure"];
  if (isRecord(failure)) {
    const nested = failure["code"];
    if (typeof nested === "string" && nested.trim() !== "") return nested.trim();
  }
  const cause = record["cause"];
  if (isRecord(cause)) {
    const nested = cause["code"];
    if (typeof nested === "string" && nested.trim() !== "") return nested.trim();
  }
  return undefined;
}

interface FinishInfo {
  kind: string | undefined;
  code: string | undefined;
}

function finishInfoOf(reason: unknown): FinishInfo {
  if (typeof reason === "string") {
    const code = /^[A-Z][A-Z0-9_]+$/.test(reason) && reason !== "STOP" ? reason : undefined;
    return { kind: reason === "STOP" ? "stop" : reason === "ERROR" ? "error" : reason === "ABORTED" ? "aborted" : reason.toLowerCase(), code };
  }
  if (isRecord(reason)) {
    const kind = typeof reason["kind"] === "string" ? reason["kind"] : undefined;
    const code = codeOf(reason);
    return { kind, code };
  }
  return { kind: undefined, code: undefined };
}

function abortableWait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || ms <= 0) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

interface ChatLikeOptions {
  system: string;
  messages: Array<{ role: "user"; content: Array<{ type: "text"; text: string }> }>;
  maxTokens: number;
  signal: AbortSignal;
}

// ---------------------------------------------------------------------------
// The run (design §4.1)
// ---------------------------------------------------------------------------

/**
 * Execute one distillation attempt for one session. ALWAYS resolves: every
 * failure is absorbed into the audit record (and never rethrown), so a
 * background run can never surface as an unhandled rejection.
 *
 * The only identity write is `ingestCandidates` (review inbox / definition
 * proposals); nothing is accepted or injected here.
 */
export async function runDistill(options: RunDistillOptions): Promise<RunDistillResult> {
  const startedAtMs = (options.now ?? (() => new Date()))().getTime();
  const at = new Date(startedAtMs).toISOString();
  const { config, stateDir, sessionId } = options;
  const route = { provider: config.provider ?? null, model: config.model ?? null };

  const proposed: DistillKindCounts = { memory: 0, definition: 0, soul: 0 };
  const written: DistillKindCounts = { memory: 0, definition: 0, soul: 0 };
  const dropped: Record<string, number> = {};
  let inputMessages = 0;
  let inputChars = 0;
  let window: { from: number; to: number } | undefined;
  let digest: string | undefined;
  let usage: DistillAuditRecord["usage"];
  const warned = options.warn ?? (() => {});

  const finish = (outcome: DistillOutcome, reason?: string): RunDistillResult => {
    const record: DistillAuditRecord = {
      at,
      session: auditSession(sessionId),
      identity_uid: options.identityUid,
      outcome,
      ...(reason !== undefined ? { reason } : {}),
      route,
      counts: {
        input_messages: inputMessages,
        input_chars: inputChars,
        proposed,
        written,
        dropped,
      },
      ...(window !== undefined ? { window } : {}),
      ...(digest !== undefined ? { digest } : {}),
      ...(usage !== undefined ? { usage } : {}),
      duration_ms: Math.max(0, (options.now ?? (() => new Date()))().getTime() - startedAtMs),
    };
    try {
      appendAuditLog(stateDir, record);
    } catch (error) {
      warned(`distill audit log write failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return { outcome, ...(reason !== undefined ? { reason } : {}), record };
  };

  try {
    if (options.signal.aborted) {
      return finish("aborted", abortReason(options.signal));
    }
    const llm = options.llm;
    if (!llm || typeof llm.prepareCall !== "function") {
      return finish("skipped", "no_llm");
    }
    if (options.identityDir === undefined || options.identityUid === "") {
      return finish("skipped", "unbound_identity");
    }
    if (!Array.isArray(options.messages) || options.messages.length === 0) {
      return finish("skipped", "blank_session");
    }

    const material = buildDistillTranscript(options.messages, {
      windowMessages: config.windowMessages,
      maxInputChars: config.maxInputChars,
    });
    inputMessages = material.inputMessages;
    inputChars = material.inputChars;
    if (material.userMessageCount === 0 || material.window === null || material.transcript === "") {
      return finish("skipped", "no_new_input");
    }
    // Window/digest describe the material handed to the model (only when it exists).
    window = material.window;
    digest = sha256Hex(material.transcript);

    // Cursor: require minNewUserMessages new human messages since the last completed run.
    const cursors = readCursors(stateDir);
    const cursor = cursors[sessionId];
    const seen =
      cursor && typeof cursor.seenUserMessages === "number" && Number.isFinite(cursor.seenUserMessages)
        ? Math.max(0, Math.floor(cursor.seenUserMessages))
        : 0;
    if (material.userMessageCount < seen + config.minNewUserMessages) {
      return finish("skipped", "no_new_input");
    }

    // Global run limits (hour / day), counted from the audit log.
    const records = readDistillAuditLog(stateDir);
    const hourCount = countRecentRuns(records, startedAtMs, 3_600_000);
    const dayCount = countRecentRuns(records, startedAtMs, 86_400_000);
    if (hourCount >= config.maxRunsPerHour || dayCount >= config.maxRunsPerDay) {
      return finish("skipped", "rate_limited");
    }

    // -----------------------------------------------------------------------
    // Call the model. No `purpose` / `sessionId` is set on purpose (design §3.5).
    // -----------------------------------------------------------------------
    const callAbort = new AbortController();
    const externalAbort = (): void => {
      callAbort.abort(abortReason(options.signal));
    };
    if (options.signal.aborted) externalAbort();
    else options.signal.addEventListener("abort", externalAbort, { once: true });
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      callAbort.abort("timeout");
    }, config.timeoutMs);

    let outputText = "";
    let finishReason: unknown;
    try {
      const maxAttempts = 1 + config.maxRetries;
      let failureOutcome: DistillOutcome | undefined;
      let failureReason: string | undefined;

      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        outputText = "";
        usage = undefined;
        finishReason = undefined;
        failureOutcome = undefined;
        failureReason = undefined;

        let call: DistillLlmPreparedCall | undefined;
        try {
          call = await llm.prepareCall!(
            { provider: config.provider, model: config.model, maxTokens: config.maxOutputTokens },
            callAbort.signal
          );
        } catch (error) {
          if (callAbort.signal.aborted) {
            failureOutcome = "aborted";
            failureReason = abortReason(callAbort.signal);
          } else {
            failureOutcome = "skipped";
            failureReason = codeOf(error) ?? "LLM_ERROR";
          }
        }
        if (failureOutcome !== undefined) {
          if (failureReason === "RATE_LIMIT" && attempt + 1 < maxAttempts) {
            await abortableWait(options.retryBackoffMs ?? 1000, callAbort.signal);
            if (callAbort.signal.aborted) {
              return finish("aborted", abortReason(callAbort.signal));
            }
            continue;
          }
          return finish(failureOutcome, failureReason);
        }
        if (!call || typeof call.stream !== "function") {
          return finish("skipped", "no_llm");
        }

        const deltas = new Map<number, string>();
        let streamFailure: unknown;
        try {
          // Prepared calls compare the dispatch options against the resolved
          // config (provider/model/controls). Carry that config through rather
          // than sending only the prompt fields.
          const streamOptions: ChatLikeOptions = {
            ...(call.config ?? {}),
            system: DISTILL_SYSTEM_PROMPT,
            messages: [
              { role: "user", content: [{ type: "text", text: material.transcript }] },
            ],
            maxTokens: config.maxOutputTokens,
            signal: callAbort.signal,
          };
          const stream = call.stream(streamOptions as unknown as Record<string, unknown>);
          for await (const rawChunk of stream as AsyncIterable<unknown>) {
            if (callAbort.signal.aborted) break;
            if (!isRecord(rawChunk)) continue;
            const chunk = rawChunk as DistillLlmStreamChunk;
            if (chunk.type === "text-delta" && typeof chunk.text === "string") {
              const index = typeof chunk.index === "number" ? chunk.index : 0;
              deltas.set(index, (deltas.get(index) ?? "") + chunk.text);
            } else if (chunk.type === "usage" && isRecord(chunk.usage)) {
              const raw = chunk.usage as DistillLlmUsageChunk;
              usage = {
                input_tokens: typeof raw.inputTokens === "number" ? raw.inputTokens : 0,
                output_tokens: typeof raw.outputTokens === "number" ? raw.outputTokens : 0,
                ...(typeof raw.cacheReadTokens === "number" ? { cache_read_tokens: raw.cacheReadTokens } : {}),
                ...(typeof raw.cacheWriteTokens === "number" ? { cache_write_tokens: raw.cacheWriteTokens } : {}),
              };
            } else if (chunk.type === "finish") {
              finishReason = chunk.reason;
              break;
            } else if (chunk.type === "error") {
              streamFailure = rawChunk;
              break;
            }
          }
        } catch (error) {
          streamFailure = error;
        }

        if (callAbort.signal.aborted) {
          return finish("aborted", abortReason(callAbort.signal));
        }

        // Assemble text-delta fragments by block index (stream order of first sight).
        outputText = [...deltas.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, text]) => text)
          .join("");

        if (streamFailure !== undefined) {
          const code = codeOf(streamFailure) ?? "LLM_ERROR";
          if (code === "RATE_LIMIT" && attempt + 1 < maxAttempts) {
            await abortableWait(options.retryBackoffMs ?? 1000, callAbort.signal);
            if (callAbort.signal.aborted) {
              return finish("aborted", abortReason(callAbort.signal));
            }
            continue;
          }
          return finish("skipped", code);
        }

        const info = finishInfoOf(finishReason);
        if (info.kind === "error") {
          const code = info.code ?? "LLM_ERROR";
          if (code === "RATE_LIMIT" && attempt + 1 < maxAttempts) {
            await abortableWait(options.retryBackoffMs ?? 1000, callAbort.signal);
            if (callAbort.signal.aborted) {
              return finish("aborted", abortReason(callAbort.signal));
            }
            continue;
          }
          return finish("skipped", code);
        }
        if (info.kind === "aborted") {
          return finish("aborted", info.code ?? "aborted");
        }
        if (info.kind !== undefined && info.kind !== "stop" && info.kind !== "max-tokens") {
          return finish("skipped", "LLM_UNEXPECTED_FINISH");
        }
        break;
      }
    } finally {
      clearTimeout(timeout);
      options.signal.removeEventListener("abort", externalAbort);
    }

    if (timedOut && callAbort.signal.aborted) {
      // handled below through abort check (defensive; stream loops already returned)
    }

    // -----------------------------------------------------------------------
    // Parse the assembled output. Invalid output → failed(DISTILL_INVALID_OUTPUT).
    // -----------------------------------------------------------------------
    let candidates: unknown[];
    try {
      candidates = parseDistillOutput(outputText, config.maxCandidatesPerRun);
    } catch (error) {
      if (error instanceof DistillOutputError) {
        // failed runs advance the cursor (design §4.1 step 3).
        try {
          writeCursor(stateDir, sessionId, material.userMessageCount, at);
        } catch (cursorError) {
          warned(`distill cursor write failed: ${cursorError instanceof Error ? cursorError.message : String(cursorError)}`);
        }
        return finish("failed", "DISTILL_INVALID_OUTPUT");
      }
      throw error;
    }

    // Count what the model proposed.
    for (const candidate of candidates) {
      if (!isRecord(candidate)) continue;
      const kind = candidate["kind"];
      if (kind === "memory" || kind === "definition" || kind === "soul") proposed[kind] += 1;
    }

    // Enforce configured kinds before ingest: anything not enabled is dropped KIND_FILTERED.
    const allowed = new Set<string>(config.kinds);
    const filtered: Array<{ item: unknown; kind: string | null }> = [];
    for (const candidate of candidates) {
      const kind = isRecord(candidate) && typeof candidate["kind"] === "string" ? (candidate["kind"] as string) : null;
      const known = kind === "memory" || kind === "definition" || kind === "soul";
      if (known && !allowed.has(kind)) {
        dropped["KIND_FILTERED"] = (dropped["KIND_FILTERED"] ?? 0) + 1;
        continue;
      }
      filtered.push({ item: candidate, kind });
    }

    // -----------------------------------------------------------------------
    // Ingest into the review inbox — the ONLY write path of this module.
    // -----------------------------------------------------------------------
    if (options.signal.aborted) {
      // Aborted just before the write: never create half a result.
      return finish("aborted", abortReason(options.signal));
    }
    let report: { added: number; dropped: Array<{ index: number; reason: string }>; warnings: string[] };
    try {
      report = await ingestCandidates(options.identityDir, {
        items: { candidates: filtered.map((entry) => entry.item) },
        transcript: material.transcript,
        session: sessionId,
        origin: "distill",
        window: material.window,
        maxItems: config.maxCandidatesPerRun,
      });
    } catch (error) {
      const code = codeOf(error);
      const reason =
        code === "CANDIDATE_INVALID" ? "DISTILL_INVALID_OUTPUT" : code ?? "INGEST_FAILED";
      // A failed run that reached the model still consumes its input (design §4.1 step 3).
      try {
        writeCursor(stateDir, sessionId, material.userMessageCount, at);
      } catch (cursorError) {
        warned(`distill cursor write failed: ${cursorError instanceof Error ? cursorError.message : String(cursorError)}`);
      }
      return finish("failed", reason);
    }

    const droppedIndexes = new Set<number>();
    for (const entry of report.dropped) {
      droppedIndexes.add(entry.index);
      dropped[entry.reason] = (dropped[entry.reason] ?? 0) + 1;
    }
    for (let index = 0; index < filtered.length; index += 1) {
      if (droppedIndexes.has(index)) continue;
      const kind = filtered[index]!.kind;
      if (kind === "memory" || kind === "definition" || kind === "soul") written[kind] += 1;
    }

    // Completed run (ok) advances the cursor.
    try {
      writeCursor(stateDir, sessionId, material.userMessageCount, at);
    } catch (cursorError) {
      warned(`distill cursor write failed: ${cursorError instanceof Error ? cursorError.message : String(cursorError)}`);
    }
    return finish("ok");
  } catch (error) {
    // Defence in depth: runDistill must never reject.
    const code = codeOf(error);
    return finish("failed", code ?? "DISTILL_FAILED");
  }
}

function abortReason(signal: AbortSignal): string {
  const reason: unknown = signal.reason;
  if (typeof reason === "string" && reason.trim() !== "") return reason;
  if (reason instanceof Error && reason.name === "AbortError") return "aborted";
  return "aborted";
}
