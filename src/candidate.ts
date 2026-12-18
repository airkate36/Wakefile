/**
 * Candidate inbox (v0.7.0): a user-reviewed queue between "something worth
 * keeping" and the identity's stores.
 *
 * An agent distils candidate memories / soul traits / definition changes out
 * of a conversation transcript; every candidate carries verbatim quotes from
 * that transcript which are checked here (never trusted). Nothing reaches
 * memory, soul/ or a definition proposal until the user accepts it —
 * `decided_by` is always "user", `status` only moves open → accepted/rejected.
 *
 * Phase A is the pure core: JSONL store + transcript evidence verification +
 * accept/reject apply. Transcript capture and the DSH/Client RPC that feeds
 * `ingestCandidates` are Phase B.
 */
import fs from "node:fs";
import path from "node:path";
import { AgentIdentityError } from "./errors.js";
import {
  MAX_OPEN_PROPOSALS,
  TRANSCRIPT_EVIDENCE_SOURCE,
  loadDefinitionProposals,
  normalizeTranscriptText,
  suggestDefinitionProposal,
  transcriptEvidenceFailure
} from "./definition-proposal.js";
import { loadIdentity } from "./identity.js";
import { rememberWithProvider } from "./provider/index.js";
import { appendSoulVersion } from "./soul.js";
import {
  DEFAULT_DATA_DIR,
  loadProvidersFile,
  selectProviderName
} from "./provider/registry.js";
import { acquireAsyncLock } from "./util/async-lock.js";
import {
  pathExists,
  parseJsonText,
  stageTextFileAtomic,
  stripBom,
  writeTextFileAtomic
} from "./util/fs.js";
import { codePointLength, sha256Hex } from "./util/text.js";
import { isUuid, uuidv7 } from "./util/uuid.js";

export const CANDIDATES_FILENAME = "candidates.jsonl";
const LOCK_FILENAME = ".candidates.lock";
export const SOUL_DIRNAME = "soul";

/** Open-candidate caps per kind (A-3). Checked per kind, under the lock. */
export const MAX_OPEN_CANDIDATES: Readonly<Record<CandidateKind, number>> = {
  memory: 50,
  soul: 20
};

export const CANDIDATE_KINDS = ["memory", "soul"] as const;
export type CandidateKind = (typeof CANDIDATE_KINDS)[number];
export type CandidateStatus = "open" | "accepted" | "rejected";
export type CandidateOrigin = "distill" | "manual";

/** Text caps in code points (A-1). */
export const MAX_CANDIDATE_TEXT_CODE_POINTS: Readonly<Record<CandidateKind, number>> = {
  memory: 2000,
  soul: 800
};
export const MAX_DEFINITION_TEXT_CODE_POINTS = 2000;
export const MAX_CANDIDATE_REASON_CODE_POINTS = 500;
export const MAX_CANDIDATE_NOTE_CODE_POINTS = 2000;
export const MAX_QUOTE_CODE_POINTS = 400;
export const MAX_CANDIDATE_ITEMS_DEFAULT = 10;

/** Minimum verified quotes per candidate kind (A-1). */
export const MIN_CANDIDATE_QUOTES: Readonly<Record<CandidateKind, number>> = {
  memory: 1,
  soul: 2
};

export const MIN_DEFINITION_QUOTES = 2;

/** Control characters other than tab / newline are never valid text. */
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000D\u000E-\u001F\u007F]/u;

/**
 * Patterns for values that look like credentials. Matching is on the
 * normalized text and is deliberately conservative: it only flags shapes
 * that are unambiguous (key-prefixed tokens, 32+ hex digits, labelled
 * secrets). The agent is told to redact before submitting; this is the
 * second line of defence, not a DLP engine.
 */
const SECRET_LIKE_PATTERNS: readonly RegExp[] = [
  /\b(?:sk|pk|akia|ghp|gho|xox[bap])[A-Za-z0-9]*[-_][A-Za-z0-9_-]{12,}/iu,
  /\b[a-f0-9]{32,}\b/iu,
  /\b(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|密钥|密码|口令)\s*[:=：]\s*\S+/iu
];

export interface CandidateEvidence {
  /** Verbatim substring of the transcript (whitespace-folded comparison). */
  quote: string;
  /** Transcript segment the quote must occur in, e.g. "m12". */
  ref?: string;
  /** Always "transcript" in v0.7.0. */
  source: string;
  /** Time the quote was verified. */
  at: string;
  /** True only after transcript verification succeeded. */
  verified: boolean;
}

export interface Candidate {
  id: string;
  at: string;
  kind: CandidateKind;
  author: "agent" | "user";
  text: string;
  reason?: string;
  evidence: CandidateEvidence[];
  /** Index range of the distilled window in the caller's message array. */
  window?: { from: number; to: number; digest: string };
  origin_session?: string;
  origin: CandidateOrigin;
  status: CandidateStatus;
  decided_by: "user";
  decided_at?: string;
  note?: string;
  applied?:
    | { provider: string; id?: string }
    | { path: string }
    | { soul_version: number };
}

const CANDIDATE_FIELDS: Readonly<Record<keyof Candidate, true>> = {
  id: true,
  at: true,
  kind: true,
  author: true,
  text: true,
  reason: true,
  evidence: true,
  window: true,
  origin_session: true,
  origin: true,
  status: true,
  decided_by: true,
  decided_at: true,
  note: true,
  applied: true
};

/** Canonical key order for a stored candidate (stable diffs, A-10 round trip). */
function finalizeCandidate(c: Candidate): Candidate {
  const out: Candidate = {
    id: c.id,
    at: c.at,
    kind: c.kind,
    author: c.author,
    text: c.text,
    ...(c.reason !== undefined ? { reason: c.reason } : {}),
    evidence: c.evidence.map((e) => ({
      quote: e.quote,
      ...(e.ref !== undefined ? { ref: e.ref } : {}),
      source: e.source,
      at: e.at,
      verified: e.verified
    })),
    ...(c.window !== undefined ? { window: { from: c.window.from, to: c.window.to, digest: c.window.digest } } : {}),
    ...(c.origin_session !== undefined ? { origin_session: c.origin_session } : {}),
    origin: c.origin,
    status: c.status,
    decided_by: "user"
  };
  if (c.decided_at !== undefined) out.decided_at = c.decided_at;
  if (c.note !== undefined) out.note = c.note;
  if (c.applied !== undefined) out.applied = { ...c.applied };
  return out;
}

export type CandidateDropReason =
  /** Not an object, unknown key, wrong type, over a length cap, empty. */
  | "INVALID_ITEM"
  /** A quote is not in the transcript (or not in the segment its ref names). */
  | "EVIDENCE_MISMATCH"
  /** The same quote (after whitespace normalisation) is repeated in one candidate. */
  | "EVIDENCE_DUPLICATE"
  /** Text / reason / quote matches a credential-shaped pattern. */
  | "SECRET_LIKE"
  /** An open candidate with the same kind + normalized text already exists. */
  | "DUPLICATE_OPEN"
  /** The same kind + normalized text was rejected before. */
  | "PREVIOUSLY_REJECTED"
  /** memory: the local provider already holds this exact text. */
  | "ALREADY_REMEMBERED"
  /** Open candidates of this kind (or open definition proposals) are at cap. */
  | "INBOX_FULL"
  /** definition: the definition-proposal layer reported a duplicate. */
  | "DEFINITION_PROPOSAL_DUPLICATE"
  /** Item kind is not accepted by this call (`kind` filter). */
  | "KIND_FILTERED";

export interface IngestDrop {
  index: number;
  reason: CandidateDropReason;
  detail: string;
}

export interface IngestCandidatesInput {
  /**
   * Parsed candidate list: either a bare array or `{ "candidates": [...] }`
   * (what the Phase B prompt asks the model to return). Max 10 items unless
   * `maxItems` says otherwise; a structural error is a thrown error, never a
   * silent skip (A-4).
   */
  items: unknown;
  /** The conversation transcript the quotes are checked against. */
  transcript: string;
  /** Conversation the candidates were distilled from (→ origin_session). */
  session?: string;
  origin: CandidateOrigin;
  /** When set, items of another kind are dropped with KIND_FILTERED. */
  kind?: CandidateKind;
  /** Index range of the distilled window in the caller's message array. */
  window?: { from: number; to: number };
  maxItems?: number;
}

export interface IngestCandidatesResult {
  added: number;
  dropped: IngestDrop[];
  /** Warnings reported by the definition-proposal layer, in item order. */
  warnings: string[];
}

export interface DecideCandidateInput {
  action: "accept" | "reject";
  note?: string;
}

export interface DecideCandidateResult {
  action: "accept" | "reject";
  candidate: Candidate;
  warnings: string[];
}

export interface ListCandidatesOptions {
  kind?: CandidateKind;
  /** Include accepted / rejected candidates (default: open only). */
  includeDecided?: boolean;
}

export function candidateInvalid(message: string): AgentIdentityError {
  return new AgentIdentityError("CANDIDATE_INVALID", message);
}

export function candidatesPath(identityDir: string): string {
  return path.join(path.resolve(identityDir), CANDIDATES_FILENAME);
}

function lockPath(identityDir: string): string {
  return path.join(path.resolve(identityDir), LOCK_FILENAME);
}

/* ------------------------------------------------------------------ */
/* Store                                                               */
/* ------------------------------------------------------------------ */

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function assertEnum<T extends string>(
  v: unknown,
  allowed: readonly T[],
  what: string
): T {
  if (typeof v !== "string" || !(allowed as readonly string[]).includes(v)) {
    throw candidateInvalid(
      `${what} must be one of ${allowed.map((a) => JSON.stringify(a)).join(", ")} (got ${JSON.stringify(v)}).`
    );
  }
  return v as T;
}

/** Assert `v` is a plain-text string: no control chars, within a code-point cap. */
function assertPlainText(
  v: unknown,
  what: string,
  maxCodePoints: number
): string {
  if (typeof v !== "string") {
    throw candidateInvalid(`${what} must be a string (got ${describe(v)}).`);
  }
  if (CONTROL_CHARS_RE.test(v)) {
    throw candidateInvalid(`${what} must not contain control characters.`);
  }
  if (codePointLength(v) > maxCodePoints) {
    throw candidateInvalid(
      `${what} exceeds ${maxCodePoints} code points (${codePointLength(v)}).`
    );
  }
  return v;
}

function describe(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "an array";
  return typeof v === "object" ? "an object" : `${typeof v} ${JSON.stringify(v)}`;
}

/** Strict parse of one stored line. Any deviation is CANDIDATE_INVALID (A-10). */
function parseStoredCandidate(line: string, lineNo: number): Candidate {
  const where = `${CANDIDATES_FILENAME} line ${lineNo}`;
  let raw: unknown;
  try {
    raw = parseJsonText(line);
  } catch (error) {
    throw candidateInvalid(`${where} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(raw)) {
    throw candidateInvalid(`${where} must be a JSON object.`);
  }
  for (const key of Object.keys(raw)) {
    if (!(key in CANDIDATE_FIELDS)) {
      throw candidateInvalid(`${where} has unknown field: ${key}`);
    }
  }
  const id = raw["id"];
  if (typeof id !== "string" || !isUuid(id) || id[14]?.toLowerCase() !== "7") {
    throw candidateInvalid(`${where}: id must be a UUIDv7 string.`);
  }
  const at = raw["at"];
  if (typeof at !== "string" || Number.isNaN(Date.parse(at))) {
    throw candidateInvalid(`${where}: at must be an ISO-8601 timestamp string.`);
  }
  const kind = assertEnum(raw["kind"], CANDIDATE_KINDS, `${where}: kind`);
  const author = assertEnum(raw["author"], ["agent", "user"] as const, `${where}: author`);
  const text = assertPlainText(raw["text"], `${where}: text`, MAX_CANDIDATE_TEXT_CODE_POINTS[kind]);
  if (text.trim().length === 0) {
    throw candidateInvalid(`${where}: text must not be blank.`);
  }
  const reasonRaw = raw["reason"];
  const reason =
    reasonRaw === undefined
      ? undefined
      : assertPlainText(reasonRaw, `${where}: reason`, MAX_CANDIDATE_REASON_CODE_POINTS);
  const evidence = parseStoredEvidence(raw["evidence"], kind, where);
  const window = raw["window"];
  if (window !== undefined) {
    if (
      !isRecord(window) ||
      !Number.isInteger(window["from"]) ||
      !Number.isInteger(window["to"]) ||
      typeof window["digest"] !== "string" ||
      (window["from"] as number) < 0 ||
      (window["to"] as number) < (window["from"] as number)
    ) {
      throw candidateInvalid(`${where}: window must be {from, to, digest} with 0 <= from <= to.`);
    }
    for (const key of Object.keys(window)) {
      if (key !== "from" && key !== "to" && key !== "digest") {
        throw candidateInvalid(`${where}: window has unknown field: ${key}`);
      }
    }
  }
  const origin_session = raw["origin_session"];
  if (origin_session !== undefined && typeof origin_session !== "string") {
    throw candidateInvalid(`${where}: origin_session must be a string.`);
  }
  const originSession =
    origin_session === undefined ? undefined : String(origin_session);
  const origin = assertEnum(raw["origin"], ["distill", "manual"] as const, `${where}: origin`);
  const status = assertEnum(raw["status"], ["open", "accepted", "rejected"] as const, `${where}: status`);
  if (raw["decided_by"] !== "user") {
    throw candidateInvalid(`${where}: decided_by must be "user".`);
  }
  const decided_at = raw["decided_at"];
  if (decided_at !== undefined && (typeof decided_at !== "string" || Number.isNaN(Date.parse(decided_at)))) {
    throw candidateInvalid(`${where}: decided_at must be an ISO-8601 timestamp string.`);
  }
  const decidedAt =
    decided_at === undefined ? undefined : String(decided_at);
  if (status === "open" && (decided_at !== undefined || raw["note"] !== undefined || raw["applied"] !== undefined)) {
    throw candidateInvalid(`${where}: an open candidate must not carry decided_at, note or applied.`);
  }
  if (status !== "open" && decided_at === undefined) {
    throw candidateInvalid(`${where}: a ${status} candidate must carry decided_at.`);
  }
  const noteRaw = raw["note"];
  const note =
    noteRaw === undefined
      ? undefined
      : assertPlainText(noteRaw, `${where}: note`, MAX_CANDIDATE_NOTE_CODE_POINTS);
  const applied = raw["applied"];
  if (applied !== undefined) {
    if (status !== "accepted") {
      throw candidateInvalid(`${where}: only an accepted candidate may carry applied.`);
    }
    if (!isRecord(applied)) {
      throw candidateInvalid(`${where}: applied must be an object.`);
    }
    const keys = Object.keys(applied);
    const isMemory = keys.includes("provider") && keys.every((k) => k === "provider" || k === "id");
    const isSoul = keys.length === 1 && keys[0] === "path";
    const isSoulVersion =
      keys.length === 1 &&
      keys[0] === "soul_version" &&
      typeof applied["soul_version"] === "number" &&
      Number.isInteger(applied["soul_version"]) &&
      (applied["soul_version"] as number) >= 1;
    if (!(isMemory || isSoul || isSoulVersion)) {
      throw candidateInvalid(`${where}: applied must be {provider, id?}, {path} or {soul_version}.`);
    }
  }
  return finalizeCandidate({
    id,
    at,
    kind,
    author,
    text,
    ...(reason !== undefined ? { reason } : {}),
    evidence,
    ...(window !== undefined
      ? { window: { from: window["from"] as number, to: window["to"] as number, digest: window["digest"] as string } }
      : {}),
    ...(originSession !== undefined ? { origin_session: originSession } : {}),
    origin,
    status,
    decided_by: "user",
    ...(decidedAt !== undefined ? { decided_at: decidedAt } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(applied !== undefined ? { applied: applied as Candidate["applied"] } : {})
  });
}

function parseStoredEvidence(
  v: unknown,
  kind: CandidateKind,
  where: string
): CandidateEvidence[] {
  if (!Array.isArray(v)) {
    throw candidateInvalid(`${where}: evidence must be an array.`);
  }
  const min = MIN_CANDIDATE_QUOTES[kind];
  if (v.length < min) {
    throw candidateInvalid(`${where}: a ${kind} candidate needs at least ${min} evidence quote(s).`);
  }
  return v.map((e, i) => {
    const ew = `${where}: evidence[${i}]`;
    if (!isRecord(e)) {
      throw candidateInvalid(`${ew} must be an object.`);
    }
    for (const key of Object.keys(e)) {
      if (key !== "quote" && key !== "ref" && key !== "source" && key !== "at" && key !== "verified") {
        throw candidateInvalid(`${ew} has unknown field: ${key}`);
      }
    }
    const quote = assertPlainText(e["quote"], `${ew}: quote`, MAX_QUOTE_CODE_POINTS);
    if (quote.trim().length === 0) {
      throw candidateInvalid(`${ew}: quote must not be blank.`);
    }
    const ref = e["ref"];
    if (ref !== undefined && (typeof ref !== "string" || !/^m\d+$/.test(ref))) {
      throw candidateInvalid(`${ew}: ref must look like "m12".`);
    }
    if (e["source"] !== TRANSCRIPT_EVIDENCE_SOURCE) {
      throw candidateInvalid(`${ew}: source must be "transcript".`);
    }
    const at = e["at"];
    if (typeof at !== "string" || Number.isNaN(Date.parse(at))) {
      throw candidateInvalid(`${ew}: at must be an ISO-8601 timestamp string.`);
    }
    if (e["verified"] !== true) {
      throw candidateInvalid(`${ew}: verified must be true.`);
    }
    return {
      quote,
      ...(ref !== undefined ? { ref } : {}),
      source: TRANSCRIPT_EVIDENCE_SOURCE,
      at,
      verified: true
    };
  });
}

/** Read and strictly parse the store. A missing file is an empty inbox. */
export function loadCandidates(identityDir: string): Candidate[] {
  const file = candidatesPath(identityDir);
  if (!pathExists(file)) return [];
  const content = stripBom(fs.readFileSync(file, "utf8"));
  const lines = content.split(/\r?\n/);
  const out: Candidate[] = [];
  const seen = new Set<string>();
  lines.forEach((line, i) => {
    if (line.trim().length === 0) return;
    const c = parseStoredCandidate(line, i + 1);
    if (seen.has(c.id)) {
      throw candidateInvalid(`${CANDIDATES_FILENAME} line ${i + 1}: duplicate id ${c.id}.`);
    }
    seen.add(c.id);
    out.push(c);
  });
  return out;
}

function writeCandidatesAtomic(identityDir: string, candidates: Candidate[]): void {
  writeTextFileAtomic(
    candidatesPath(identityDir),
    candidates.length === 0 ? "" : candidates.map((c) => JSON.stringify(c)).join("\n") + "\n"
  );
}

function replaceCandidate(list: Candidate[], next: Candidate): Candidate[] {
  return list.map((c) => (c.id === next.id ? next : c));
}

function selectCandidate(list: Candidate[], id: string): Candidate {
  const needle = id.trim().toLowerCase();
  const exact = list.find((c) => c.id.toLowerCase() === needle);
  if (exact !== undefined) return exact;
  const matches = list.filter((c) => c.id.toLowerCase().startsWith(needle));
  if (matches.length === 1) return matches[0]!;
  if (matches.length === 0) {
    throw new AgentIdentityError(
      "CANDIDATE_NOT_FOUND",
      `No candidate matches "${id}".`
    );
  }
  throw candidateInvalid(
    `"${id}" is ambiguous: ${matches.length} candidates share this prefix. Use the full id.`
  );
}

async function acquireCandidatesLock(identityDir: string): Promise<() => void> {
  const lock = await acquireAsyncLock(lockPath(identityDir), {
    timeoutMs: 5000,
    staleMs: 15000,
    onTimeout: (lockPath: string) =>
      candidateInvalid(`Could not acquire the candidate inbox lock (${lockPath}) within 5000 ms. Another process may be holding it; retry.`)
  });
  return () => lock.release();
}

/* ------------------------------------------------------------------ */
/* Ingest                                                              */
/* ------------------------------------------------------------------ */

interface PreparedItem {
  index: number;
  kind: CandidateKind | "definition";
  text: string;
  reason?: string;
  evidence: Array<{ quote: string; ref?: string }>;
}

function secretLike(s: string): boolean {
  const folded = s.toLowerCase();
  return SECRET_LIKE_PATTERNS.some((re) => re.test(folded));
}

/** Normalized de-duplication key for a text. */
export function candidateDedupeKey(text: string): string {
  return normalizeTranscriptText(text.normalize("NFKC")).toLowerCase();
}

function drop(index: number, reason: CandidateDropReason, detail: string): IngestDrop {
  return { index, reason, detail };
}

/**
 * Structural validation of one submitted item (design §3.5 step 1). Returns
 * a prepared item or a drop record. No transcript is consulted here.
 */
function prepareItem(
  item: unknown,
  index: number,
  allowedKind: CandidateKind | undefined
): { ok: true; item: PreparedItem } | { ok: false; drop: IngestDrop } {
  const bad = (detail: string) => ({ ok: false as const, drop: drop(index, "INVALID_ITEM", detail) });
  if (!isRecord(item)) {
    return bad(`item must be an object (got ${describe(item)}).`);
  }
  const keys = Object.keys(item);
  const allowed = new Set(["kind", "text", "evidence", "reason"]);
  const extra = keys.filter((k) => !allowed.has(k));
  if (extra.length > 0) {
    return bad(`unknown key(s): ${extra.map((k) => JSON.stringify(k)).join(", ")}. Allowed: kind, text, evidence, reason.`);
  }
  const kind = item["kind"];
  if (kind !== "memory" && kind !== "soul" && kind !== "definition") {
    return bad(`kind must be one of "memory", "soul", "definition" (got ${describe(kind)}).`);
  }
  if (allowedKind !== undefined && kind !== allowedKind) {
    return { ok: false, drop: drop(index, "KIND_FILTERED", `kind "${kind}" is not accepted by this call (kind: "${allowedKind}").`) };
  }
  const text = item["text"];
  const textCap = kind === "definition" ? MAX_DEFINITION_TEXT_CODE_POINTS : MAX_CANDIDATE_TEXT_CODE_POINTS[kind];
  if (typeof text !== "string" || text.trim().length === 0) {
    return bad(`text must be a non-empty string (got ${describe(text)}).`);
  }
  if (CONTROL_CHARS_RE.test(text)) {
    return bad("text must not contain control characters.");
  }
  if (codePointLength(text) > textCap) {
    return bad(`text exceeds ${textCap} code points for kind "${kind}" (${codePointLength(text)}).`);
  }
  const reason = item["reason"];
  if (reason !== undefined) {
    if (typeof reason !== "string" || reason.trim().length === 0) {
      return bad(`reason must be a non-empty string when given (got ${describe(reason)}).`);
    }
    if (CONTROL_CHARS_RE.test(reason) || codePointLength(reason) > MAX_CANDIDATE_REASON_CODE_POINTS) {
      return bad(`reason must be plain text of at most ${MAX_CANDIDATE_REASON_CODE_POINTS} code points.`);
    }
  }
  const ev = item["evidence"];
  if (!Array.isArray(ev)) {
    return bad(`evidence must be an array of {quote, ref?} (got ${describe(ev)}).`);
  }
  const minQuotes = kind === "definition" ? MIN_DEFINITION_QUOTES : MIN_CANDIDATE_QUOTES[kind];
  if (ev.length < minQuotes) {
    return bad(`a "${kind}" candidate needs at least ${minQuotes} evidence quote(s) (got ${ev.length}).`);
  }
  const evidence: Array<{ quote: string; ref?: string }> = [];
  const seenQuotes = new Set<string>();
  for (let i = 0; i < ev.length; i += 1) {
    const e = ev[i];
    const ew = `evidence[${i}]`;
    if (!isRecord(e)) {
      return bad(`${ew} must be an object (got ${describe(e)}).`);
    }
    const ekeys = Object.keys(e);
    const eextra = ekeys.filter((k) => k !== "quote" && k !== "ref");
    if (eextra.length > 0) {
      return bad(`${ew} has unknown key(s): ${eextra.map((k) => JSON.stringify(k)).join(", ")}. Allowed: quote, ref.`);
    }
    const quote = e["quote"];
    if (typeof quote !== "string" || quote.trim().length === 0) {
      return bad(`${ew}.quote must be a non-empty string (got ${describe(quote)}).`);
    }
    if (CONTROL_CHARS_RE.test(quote)) {
      return bad(`${ew}.quote must not contain control characters.`);
    }
    if (codePointLength(quote) > MAX_QUOTE_CODE_POINTS) {
      return bad(`${ew}.quote exceeds ${MAX_QUOTE_CODE_POINTS} code points (${codePointLength(quote)}).`);
    }
    const ref = e["ref"];
    if (ref !== undefined && (typeof ref !== "string" || !/^m\d+$/.test(ref))) {
      return bad(`${ew}.ref must look like "m12" (got ${describe(ref)}).`);
    }
    const normalizedQuote = normalizeTranscriptText(quote);
    if (seenQuotes.has(normalizedQuote)) {
      return {
        ok: false,
        drop: drop(index, "EVIDENCE_DUPLICATE", `${ew}.quote repeats an earlier quote in this candidate.`),
      };
    }
    seenQuotes.add(normalizedQuote);
    evidence.push({ quote, ...(ref !== undefined ? { ref } : {}) });
  }
  return { ok: true, item: { index, kind, text, ...(reason !== undefined ? { reason } : {}), evidence } };
}

/** Texts already held by the local provider (exact-match check, A-5). */
function readLocalMemoryTexts(identityDir: string): string[] | null {
  const config = loadProvidersFile(identityDir);
  if (config === null) return null;
  const name = selectProviderName(config);
  if (name === null) return null;
  const provider = config.providers[name];
  if (provider === undefined || provider.type !== "local") return null;
  const dataDir = path.resolve(identityDir, provider.data_dir ?? DEFAULT_DATA_DIR);
  let files: string[];
  try {
    files = fs.readdirSync(dataDir).filter((f) => f.endsWith(".jsonl")).sort();
  } catch {
    return [];
  }
  const texts: string[] = [];
  for (const file of files) {
    let content: string;
    try {
      content = fs.readFileSync(path.join(dataDir, file), "utf8");
    } catch {
      continue;
    }
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      let obj: unknown;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (isRecord(obj) && typeof obj["text"] === "string") texts.push(obj["text"]);
    }
  }
  return texts;
}

/**
 * Distil candidates out of a transcript into the inbox (design §3.5).
 *
 * Structural problems in `items` itself throw (A-4); each item is then
 * either added or reported in `dropped` with a reason. Definition items go
 * to the definition-proposal layer (they do not appear in candidates.jsonl);
 * memory / soul items are appended under the inbox lock. Never writes to
 * memory, soul/ or persona — that only happens in `decideCandidate`.
 */
export async function ingestCandidates(
  identityDir: string,
  input: IngestCandidatesInput
): Promise<IngestCandidatesResult> {
  const dir = path.resolve(identityDir);
  const origin = assertEnum(input.origin, ["distill", "manual"] as const, "origin");
  if (input.kind !== undefined) {
    assertEnum(input.kind, CANDIDATE_KINDS, "kind");
  }
  if (typeof input.transcript !== "string") {
    throw candidateInvalid("transcript must be a string.");
  }
  if (input.session !== undefined && (typeof input.session !== "string" || input.session.length === 0)) {
    throw candidateInvalid("session must be a non-empty string when given.");
  }
  if (input.window !== undefined) {
    if (
      !Number.isInteger(input.window.from) ||
      !Number.isInteger(input.window.to) ||
      input.window.from < 0 ||
      input.window.to < input.window.from
    ) {
      throw candidateInvalid("window must be {from, to} with integers 0 <= from <= to.");
    }
  }
  const maxItems = input.maxItems ?? MAX_CANDIDATE_ITEMS_DEFAULT;
  if (!Number.isInteger(maxItems) || maxItems < 1) {
    throw candidateInvalid("maxItems must be a positive integer.");
  }
  const list = Array.isArray(input.items)
    ? input.items
    : isRecord(input.items) && Array.isArray(input.items["candidates"])
      ? (input.items["candidates"] as unknown[])
      : null;
  if (list === null) {
    throw candidateInvalid(
      `items must be an array of candidates or an object with a "candidates" array (got ${describe(input.items)}).`
    );
  }
  if (list.length > maxItems) {
    throw candidateInvalid(`items has ${list.length} entries; at most ${maxItems} are accepted per call.`);
  }

  loadIdentity(dir);
  // Fail fast on a corrupt store before anything is written (A-10).
  loadCandidates(dir);

  const dropped: IngestDrop[] = [];
  const warnings: string[] = [];
  const prepared: Array<{ item: PreparedItem & { kind: CandidateKind }; evidence: CandidateEvidence[] }> = [];
  let openProposals: number | null = null;

  for (let index = 0; index < list.length; index += 1) {
    const result = prepareItem(list[index], index, input.kind);
    if (!result.ok) {
      dropped.push(result.drop);
      continue;
    }
    const item = result.item;

    // Step 2: every quote must be verbatim in the transcript (A-2).
    let mismatch: string | null = null;
    for (const [i, e] of item.evidence.entries()) {
      mismatch = transcriptEvidenceFailure(input.transcript, e.quote, e.ref);
      if (mismatch !== null) {
        dropped.push(drop(index, "EVIDENCE_MISMATCH", `evidence[${i}]: ${mismatch}`));
        break;
      }
    }
    if (mismatch !== null) continue;

    // Step 3: credential-shaped content is dropped, never stored (A-7).
    const secretHit = [item.text, item.reason ?? "", ...item.evidence.map((e) => e.quote)].find(secretLike);
    if (secretHit !== undefined) {
      dropped.push(drop(index, "SECRET_LIKE", "text, reason or a quote looks like a credential; redact it before resubmitting."));
      continue;
    }

    if (item.kind === "definition") {
      // Definition items bypass the inbox: one proposal each (A-9).
      if (openProposals === null) {
        openProposals = loadDefinitionProposals(dir).filter((p) => p.status === "open").length;
      }
      if (openProposals >= MAX_OPEN_PROPOSALS) {
        dropped.push(drop(index, "INBOX_FULL", `definition: ${openProposals} open proposals already (max ${MAX_OPEN_PROPOSALS}).`));
        continue;
      }
      try {
        const proposal = await suggestDefinitionProposal(dir, {
          author: "agent",
          text: item.text,
          reason: item.reason ?? `distilled candidate ${index}`,
          evidence: item.evidence.map((e) => ({ quote: e.quote, ...(e.ref !== undefined ? { ref: e.ref } : {}), source: TRANSCRIPT_EVIDENCE_SOURCE })),
          ...(input.session !== undefined ? { session: input.session } : {}),
          transcript: input.transcript
        });
        openProposals += 1;
        warnings.push(`item ${index}: definition proposal ${proposal.proposal.id} created; it is not a candidate.`);
      } catch (error) {
        if (error instanceof AgentIdentityError && error.code === "DEFINITION_PROPOSAL_DUPLICATE") {
          dropped.push(drop(index, "DEFINITION_PROPOSAL_DUPLICATE", error.message));
          continue;
        }
        throw error;
      }
      continue;
    }

    const narrowed: PreparedItem & { kind: CandidateKind } = { ...item, kind: item.kind };
    prepared.push({
      item: narrowed,
      evidence: item.evidence.map((e) => ({
        quote: e.quote,
        ...(e.ref !== undefined ? { ref: e.ref } : {}),
        source: TRANSCRIPT_EVIDENCE_SOURCE,
        at: new Date().toISOString(),
        verified: true
      }))
    });
  }

  if (prepared.length === 0) {
    return { added: 0, dropped, warnings };
  }

  // Steps 4-5: de-duplication and caps, under the lock, against the latest store.
  const release = await acquireCandidatesLock(dir);
  try {
    const existing = loadCandidates(dir);
    const openKeys = new Set<string>();
    const rejectedKeys = new Set<string>();
    for (const c of existing) {
      const key = `${c.kind}\u0000${candidateDedupeKey(c.text)}`;
      if (c.status === "open") openKeys.add(key);
      if (c.status === "rejected") rejectedKeys.add(key);
    }
    const localTexts = readLocalMemoryTexts(dir);
    const localKeys = localTexts === null ? null : new Set(localTexts.map(candidateDedupeKey));
    let openByKind: Record<CandidateKind, number> = { memory: 0, soul: 0 };
    for (const c of existing) if (c.status === "open") openByKind[c.kind] += 1;

    const now = new Date().toISOString();
    const window = input.window === undefined
      ? undefined
      : { from: input.window.from, to: input.window.to, digest: sha256Hex(input.transcript) };
    let next = existing;
    let added = 0;
    for (const p of prepared) {
      const key = `${p.item.kind}\u0000${candidateDedupeKey(p.item.text)}`;
      if (openKeys.has(key)) {
        dropped.push(drop(p.item.index, "DUPLICATE_OPEN", `an open ${p.item.kind} candidate with the same text already exists.`));
        continue;
      }
      if (rejectedKeys.has(key)) {
        dropped.push(drop(p.item.index, "PREVIOUSLY_REJECTED", `a ${p.item.kind} candidate with the same text was rejected before.`));
        continue;
      }
      if (localKeys !== null && p.item.kind === "memory" && localKeys.has(candidateDedupeKey(p.item.text))) {
        dropped.push(drop(p.item.index, "ALREADY_REMEMBERED", "the local provider already holds this exact text."));
        continue;
      }
      if (openByKind[p.item.kind] >= MAX_OPEN_CANDIDATES[p.item.kind]) {
        dropped.push(drop(p.item.index, "INBOX_FULL", `${p.item.kind}: ${openByKind[p.item.kind]} open candidates already (max ${MAX_OPEN_CANDIDATES[p.item.kind]}).`));
        continue;
      }
      const record = finalizeCandidate({
        id: uuidv7(),
        at: now,
        kind: p.item.kind,
        author: "agent",
        text: p.item.text,
        ...(p.item.reason !== undefined ? { reason: p.item.reason } : {}),
        evidence: p.evidence,
        ...(window !== undefined ? { window } : {}),
        ...(input.session !== undefined ? { origin_session: input.session } : {}),
        origin,
        status: "open",
        decided_by: "user"
      });
      next = [...next, record];
      openKeys.add(key);
      openByKind[p.item.kind] += 1;
      added += 1;
    }
    if (added > 0) writeCandidatesAtomic(dir, next);
    return { added, dropped, warnings };
  } finally {
    release();
  }
}

/* ------------------------------------------------------------------ */
/* List / show / decide                                                */
/* ------------------------------------------------------------------ */

export async function listCandidates(
  identityDir: string,
  opts: ListCandidatesOptions = {}
): Promise<Candidate[]> {
  const dir = path.resolve(identityDir);
  loadIdentity(dir);
  if (opts.kind !== undefined) assertEnum(opts.kind, CANDIDATE_KINDS, "kind");
  const all = loadCandidates(dir);
  return all.filter(
    (c) =>
      (opts.kind === undefined || c.kind === opts.kind) &&
      (opts.includeDecided === true || c.status === "open")
  );
}

export async function getCandidate(identityDir: string, id: string): Promise<Candidate> {
  const dir = path.resolve(identityDir);
  loadIdentity(dir);
  return selectCandidate(loadCandidates(dir), id);
}

function normalizeNote(note: string | undefined): string | undefined {
  if (note === undefined) return undefined;
  const trimmed = note.trim();
  if (trimmed.length === 0) return undefined;
  return assertPlainText(trimmed, "note", MAX_CANDIDATE_NOTE_CODE_POINTS);
}

/**
 * User decision on one open candidate (design §3.6). Rejection only flips
 * status. Acceptance applies the candidate to its store:
 *  - memory → provider `remember` with idempotency key `candidate:<id>`
 *    (a retry after a crash cannot double-write);
 *  - soul   → versioned soul store (`soul/active.json` + `soul/history.jsonl`)
 *    via `appendSoulVersion`; a candidate whose id is already present is an
 *    idempotent crash-window completion (no new version, still marked accepted).
 * On any apply failure the candidate stays open and the error is rethrown.
 */
export async function decideCandidate(
  identityDir: string,
  id: string,
  decision: DecideCandidateInput
): Promise<DecideCandidateResult> {
  const dir = path.resolve(identityDir);
  if (decision.action !== "accept" && decision.action !== "reject") {
    throw candidateInvalid(`action must be "accept" or "reject" (got ${describe(decision.action)}).`);
  }
  const note = normalizeNote(decision.note);
  const cfg = loadIdentity(dir);
  const release = await acquireCandidatesLock(dir);
  try {
    const current = selectCandidate(loadCandidates(dir), id);
    if (current.status !== "open") {
      throw new AgentIdentityError(
        "CANDIDATE_ALREADY_DECIDED",
        `Candidate ${current.id} was already ${current.status}.`
      );
    }
    const now = new Date().toISOString();
    const commit = (updated: Candidate): Candidate[] =>
      replaceCandidate(loadCandidates(dir), updated);

    if (decision.action === "reject") {
      const updated = finalizeCandidate({ ...current, status: "rejected", decided_at: now, ...(note !== undefined ? { note } : {}) });
      writeCandidatesAtomic(dir, commit(updated));
      return { action: "reject", candidate: updated, warnings: [] };
    }

    if (current.kind === "memory") {
      const out = await rememberWithProvider({
        identityDir: dir,
        uid: cfg.uid,
        text: current.text,
        ...(current.origin_session !== undefined ? { sessionId: current.origin_session } : {}),
        idempotencyKey: `candidate:${current.id}`
      });
      const applied = { provider: out.providerName, ...(out.id !== undefined ? { id: out.id } : {}) };
      const updated = finalizeCandidate({
        ...current,
        status: "accepted",
        decided_at: now,
        ...(note !== undefined ? { note } : {}),
        applied
      });
      writeCandidatesAtomic(dir, commit(updated));
      return { action: "accept", candidate: updated, warnings: out.warnings ?? [] };
    }

    // soul: append to the versioned store. A candidate whose id is already in
    // the store (crash between the soul write and the candidate status write) is
    // an idempotent completion: appendSoulVersion returns unchanged, the version
    // stays put, and the candidate is still marked accepted with that version.
    const appended = await appendSoulVersion(dir, {
      id: current.id,
      text: current.text,
      source: "candidate",
      candidate_id: current.id,
      at: now
    });
    const updated = finalizeCandidate({
      ...current,
      status: "accepted",
      decided_at: now,
      ...(note !== undefined ? { note } : {}),
      applied: { soul_version: appended.state.version }
    });
    writeCandidatesAtomic(dir, commit(updated));
    return { action: "accept", candidate: updated, warnings: [] };
  } finally {
    release();
  }
}
