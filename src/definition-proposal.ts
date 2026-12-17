import fs from "node:fs";
import path from "node:path";
import { AgentIdentityError } from "./errors.js";
import {
  describeDefinition,
  effectiveDefinition,
  loadDefinitionHistory,
  setDefinition,
  type DefinitionAuthor,
  type DefinitionVersion,
} from "./definition.js";
import { loadIdentity } from "./identity.js";
import {
  DEFAULT_DATA_DIR,
  loadProvidersFile,
  selectProviderName,
} from "./provider/registry.js";
import { codePointLength } from "./util/text.js";
import { pathExists, stageTextFileAtomic } from "./util/fs.js";
import { isUuid, uuidv7 } from "./util/uuid.js";
import { acquireAsyncLock } from "./util/async-lock.js";
import { parseJsonText, stripBom } from "./util/fs.js";

/**
 * D4a: definition proposals — a reviewable, non-authoritative staging area for
 * suggested definition text. The proposals file is never consulted by wake;
 * `identity.json` / `definition-history.jsonl` change only on accept.
 */
export const DEFINITION_PROPOSALS_FILENAME = "definition-proposals.jsonl";
export const DEFINITION_PROPOSALS_LOCK_FILENAME = ".definition-proposals.lock";
export const MAX_OPEN_PROPOSALS = 20;
export const MAX_EVIDENCE_QUOTE_CODE_POINTS = 400;
export const MIN_EVIDENCE_QUOTES = 2;

/**
 * Evidence `source` value meaning "verified against the supplied conversation
 * transcript" (`SuggestProposalInput.transcript`). Any other source keeps the
 * historical local-memory / MCP semantics.
 */
export const TRANSCRIPT_EVIDENCE_SOURCE = "transcript";

export type ProposalStatus = "open" | "accepted" | "rejected";

/** Evidence as supplied by the proposer (CLI `--evidence` / `--evidence-file`). */
export interface ProposalEvidenceInput {
  quote: string;
  ref?: string;
  source?: string;
  at?: string;
}

/** Evidence as stored: `verified` is assigned by the store, never by the caller. */
export interface ProposalEvidence {
  quote: string;
  ref?: string;
  source?: string;
  at?: string;
  verified: boolean;
}

export interface DefinitionProposal {
  id: string;
  at: string;
  author: DefinitionAuthor;
  base_version: number;
  text: string;
  reason?: string;
  evidence: ProposalEvidence[];
  status: ProposalStatus;
  decided_by: "user";
  decided_at?: string;
  note?: string;
  applied_version?: number;
  origin_session?: string;
}

/** Read-side view: `expired` is derived from the current definition version and never persisted. */
export interface ProposalView extends DefinitionProposal {
  expired: boolean;
}

export interface SuggestProposalInput {
  author: DefinitionAuthor;
  text: string;
  /** Raw parsed JSON value: an array of `{quote, ref?, source?, at?}` objects. */
  evidence: unknown;
  reason?: string;
  session?: string;
  /**
   * Conversation transcript used to verify evidence entries whose
   * `source` is "transcript". Lines look like `[m12 user] text`. Never stored.
   */
  transcript?: string;
}

export interface SuggestProposalResult {
  proposal: ProposalView;
  warnings: string[];
}

export interface ListProposalsOptions {
  /** Include accepted / rejected proposals; default lists every open one (expired included). */
  all?: boolean;
}

export interface ProposalListResult {
  current_version: number;
  proposals: ProposalView[];
}

export interface DecideProposalOptions {
  note?: string;
}

export interface AcceptProposalResult {
  proposal: ProposalView;
  definition: DefinitionVersion;
  reconciled: boolean;
}

export interface RejectProposalResult {
  proposal: ProposalView;
}

const PROPOSAL_FIELDS = [
  "id",
  "at",
  "author",
  "base_version",
  "text",
  "reason",
  "evidence",
  "status",
  "decided_by",
  "decided_at",
  "note",
  "applied_version",
  "origin_session",
] as const;

const EVIDENCE_INPUT_FIELDS = ["quote", "ref", "source", "at"] as const;
const EVIDENCE_STORED_FIELDS = ["quote", "ref", "source", "at", "verified"] as const;

function invalid(message: string): AgentIdentityError {
  return new AgentIdentityError("DEFINITION_INVALID", message);
}

function proposalInvalid(message: string): AgentIdentityError {
  return new AgentIdentityError("DEFINITION_PROPOSAL_INVALID", message);
}

function duplicateError(message: string): AgentIdentityError {
  return new AgentIdentityError("DEFINITION_PROPOSAL_DUPLICATE", message);
}

function notFoundError(pid: string): AgentIdentityError {
  return new AgentIdentityError(
    "DEFINITION_PROPOSAL_NOT_FOUND",
    `Definition proposal not found: ${pid}`
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIsoTime(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim() !== "" &&
    !Number.isNaN(Date.parse(value))
  );
}

function proposalPath(identityDir: string): string {
  return path.join(identityDir, DEFINITION_PROPOSALS_FILENAME);
}

// ---------------------------------------------------------------------------
// Input parsing / validation
// ---------------------------------------------------------------------------

/**
 * Validate caller-supplied evidence. Each entry accepts only quote/ref/source/at
 * (a caller cannot pre-set `verified`). At least two entries with two different
 * quotes are required.
 */
export function parseProposalEvidence(raw: unknown): ProposalEvidenceInput[] {
  if (!Array.isArray(raw)) {
    throw proposalInvalid(
      "evidence must be a JSON array of {quote, ref?, source?, at?} objects."
    );
  }
  const out: ProposalEvidenceInput[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item: unknown = raw[i];
    const where = `evidence[${i}]`;
    if (!isPlainObject(item)) {
      throw proposalInvalid(`${where} must be a JSON object.`);
    }
    for (const key of Object.keys(item)) {
      if (!(EVIDENCE_INPUT_FIELDS as readonly string[]).includes(key)) {
        throw proposalInvalid(
          `${where} has unknown field: ${key} (only quote, ref, source, at are accepted; verified is assigned by the store).`
        );
      }
    }
    const quote = item["quote"];
    if (typeof quote !== "string" || quote.trim() === "") {
      throw proposalInvalid(`${where} quote must be a non-empty string.`);
    }
    const quoteChars = codePointLength(quote);
    if (quoteChars > MAX_EVIDENCE_QUOTE_CODE_POINTS) {
      throw proposalInvalid(
        `${where} quote is ${quoteChars} Unicode code points (max ${MAX_EVIDENCE_QUOTE_CODE_POINTS}).`
      );
    }
    const ev: ProposalEvidenceInput = { quote };
    for (const key of ["ref", "source", "at"] as const) {
      const value = item[key];
      if (value !== undefined) {
        if (typeof value !== "string" || value.length === 0) {
          throw proposalInvalid(`${where} ${key} must be a non-empty string.`);
        }
        ev[key] = value;
      }
    }
    out.push(ev);
  }
  if (out.length < MIN_EVIDENCE_QUOTES) {
    throw proposalInvalid(
      `At least ${MIN_EVIDENCE_QUOTES} evidence entries with different quotes are required (got ${out.length}).`
    );
  }
  if (new Set(out.map((e) => e.quote)).size < MIN_EVIDENCE_QUOTES) {
    throw proposalInvalid(
      `At least ${MIN_EVIDENCE_QUOTES} different quotes are required; evidence quotes must not repeat.`
    );
  }
  return out;
}

function finalizeEvidence(
  ev: ProposalEvidenceInput,
  verified: boolean
): ProposalEvidence {
  return {
    quote: ev.quote,
    ...(ev.ref !== undefined ? { ref: ev.ref } : {}),
    ...(ev.source !== undefined ? { source: ev.source } : {}),
    ...(ev.at !== undefined ? { at: ev.at } : {}),
    verified,
  };
}

function finalizeProposal(p: DefinitionProposal): DefinitionProposal {
  return {
    id: p.id,
    at: p.at,
    author: p.author,
    base_version: p.base_version,
    text: p.text,
    ...(p.reason !== undefined ? { reason: p.reason } : {}),
    evidence: p.evidence.map((e) => finalizeEvidence(e, e.verified)),
    status: p.status,
    decided_by: p.decided_by,
    ...(p.decided_at !== undefined ? { decided_at: p.decided_at } : {}),
    ...(p.note !== undefined ? { note: p.note } : {}),
    ...(p.applied_version !== undefined
      ? { applied_version: p.applied_version }
      : {}),
    ...(p.origin_session !== undefined
      ? { origin_session: p.origin_session }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Storage: definition-proposals.jsonl (strict load, atomic rewrite under lock)
// ---------------------------------------------------------------------------

function validateStoredEvidence(
  raw: unknown,
  where: string
): ProposalEvidence {
  if (!isPlainObject(raw)) {
    throw invalid(`${where} must be a JSON object.`);
  }
  for (const key of Object.keys(raw)) {
    if (!(EVIDENCE_STORED_FIELDS as readonly string[]).includes(key)) {
      throw invalid(`${where} has unknown field: ${key}`);
    }
  }
  const quote = raw["quote"];
  if (typeof quote !== "string" || quote.trim() === "") {
    throw invalid(`${where} quote must be a non-empty string.`);
  }
  const quoteChars = codePointLength(quote);
  if (quoteChars > MAX_EVIDENCE_QUOTE_CODE_POINTS) {
    throw invalid(
      `${where} quote is ${quoteChars} Unicode code points (max ${MAX_EVIDENCE_QUOTE_CODE_POINTS}).`
    );
  }
  const ev: ProposalEvidenceInput = { quote };
  for (const key of ["ref", "source", "at"] as const) {
    const value = raw[key];
    if (value !== undefined) {
      if (typeof value !== "string" || value.length === 0) {
        throw invalid(`${where} ${key} must be a non-empty string.`);
      }
      ev[key] = value;
    }
  }
  const verified = raw["verified"];
  if (typeof verified !== "boolean") {
    throw invalid(`${where} verified must be a boolean.`);
  }
  return finalizeEvidence(ev, verified);
}

function validateProposalRecord(data: unknown, index: number): DefinitionProposal {
  const where = `${DEFINITION_PROPOSALS_FILENAME} line ${index + 1}`;
  if (!isPlainObject(data)) {
    throw invalid(`${where} must be a JSON object.`);
  }
  for (const key of Object.keys(data)) {
    if (!(PROPOSAL_FIELDS as readonly string[]).includes(key)) {
      throw invalid(`${where} has unknown field: ${key}`);
    }
  }
  const id = data["id"];
  if (typeof id !== "string" || !isUuid(id) || id[14]?.toLowerCase() !== "7") {
    throw invalid(`${where} id must be a UUIDv7 string.`);
  }
  if (!isIsoTime(data["at"])) {
    throw invalid(`${where} has invalid "at".`);
  }
  const author = data["author"];
  if (author !== "user" && author !== "agent") {
    throw invalid(`${where} author must be "user" or "agent".`);
  }
  const baseVersion = data["base_version"];
  if (
    typeof baseVersion !== "number" ||
    !Number.isInteger(baseVersion) ||
    baseVersion < 0
  ) {
    throw invalid(`${where} base_version must be a non-negative integer.`);
  }
  const text = data["text"];
  if (typeof text !== "string" || effectiveDefinition(text) === "") {
    throw invalid(`${where} text must be a non-empty string.`);
  }
  const reason = data["reason"];
  if (reason !== undefined && typeof reason !== "string") {
    throw invalid(`${where} reason must be a string.`);
  }
  const rawEvidence = data["evidence"];
  if (!Array.isArray(rawEvidence)) {
    throw invalid(`${where} evidence must be an array.`);
  }
  if (rawEvidence.length < MIN_EVIDENCE_QUOTES) {
    throw invalid(
      `${where} needs at least ${MIN_EVIDENCE_QUOTES} evidence entries.`
    );
  }
  const evidence = rawEvidence.map((e, i) =>
    validateStoredEvidence(e, `${where} evidence[${i}]`)
  );
  if (new Set(evidence.map((e) => e.quote)).size < MIN_EVIDENCE_QUOTES) {
    throw invalid(
      `${where} needs at least ${MIN_EVIDENCE_QUOTES} different evidence quotes.`
    );
  }
  const status = data["status"];
  if (status !== "open" && status !== "accepted" && status !== "rejected") {
    throw invalid(`${where} status must be "open", "accepted" or "rejected".`);
  }
  if (data["decided_by"] !== "user") {
    throw invalid(`${where} decided_by must be "user".`);
  }
  const decidedAt = data["decided_at"];
  if (status === "open") {
    if (decidedAt !== undefined) {
      throw invalid(`${where} open proposal must not have decided_at.`);
    }
    if (data["applied_version"] !== undefined) {
      throw invalid(`${where} open proposal must not have applied_version.`);
    }
  } else {
    if (!isIsoTime(decidedAt)) {
      throw invalid(`${where} ${status} proposal must have a valid decided_at.`);
    }
  }
  const appliedVersion = data["applied_version"];
  if (status === "accepted") {
    if (
      typeof appliedVersion !== "number" ||
      !Number.isInteger(appliedVersion) ||
      appliedVersion !== baseVersion + 1
    ) {
      throw invalid(
        `${where} accepted proposal must have applied_version = base_version + 1 (${baseVersion + 1}).`
      );
    }
  } else if (appliedVersion !== undefined) {
    throw invalid(`${where} only accepted proposals may have applied_version.`);
  }
  const note = data["note"];
  if (note !== undefined && typeof note !== "string") {
    throw invalid(`${where} note must be a string.`);
  }
  const originSession = data["origin_session"];
  if (originSession !== undefined && typeof originSession !== "string") {
    throw invalid(`${where} origin_session must be a string.`);
  }
  return finalizeProposal({
    id,
    at: data["at"],
    author,
    base_version: baseVersion,
    text,
    ...(reason !== undefined ? { reason } : {}),
    evidence,
    status,
    decided_by: "user",
    ...(decidedAt !== undefined ? { decided_at: decidedAt } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(appliedVersion !== undefined ? { applied_version: appliedVersion } : {}),
    ...(originSession !== undefined ? { origin_session: originSession } : {}),
  });
}

/** Strict parser for definition-proposals.jsonl. Any malformed line throws DEFINITION_INVALID. */
export function parseDefinitionProposals(raw: string): DefinitionProposal[] {
  if (raw.trim() === "") return [];
  const lines = raw.split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const out: DefinitionProposal[] = [];
  const ids = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line.trim() === "") {
      throw invalid(`${DEFINITION_PROPOSALS_FILENAME} line ${i + 1} is empty.`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripBom(line));
    } catch (err) {
      throw invalid(
        `${DEFINITION_PROPOSALS_FILENAME} line ${i + 1} is not valid JSON: ${(err as Error).message}`
      );
    }
    const rec = validateProposalRecord(parsed, i);
    if (ids.has(rec.id)) {
      throw invalid(
        `${DEFINITION_PROPOSALS_FILENAME} line ${i + 1} duplicates proposal id ${rec.id}.`
      );
    }
    ids.add(rec.id);
    out.push(rec);
  }
  return out;
}

/** Load and validate proposals. A missing file means "no proposals" (zero behavior change). */
export function loadDefinitionProposals(
  identityDir: string
): DefinitionProposal[] {
  const file = proposalPath(identityDir);
  if (!pathExists(file)) return [];
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    throw invalid(
      `Cannot read ${DEFINITION_PROPOSALS_FILENAME}: ${(err as Error).message}`
    );
  }
  return parseDefinitionProposals(raw);
}

function serializeProposals(records: DefinitionProposal[]): string {
  if (records.length === 0) return "";
  return (
    records.map((r) => JSON.stringify(finalizeProposal(r))).join("\n") + "\n"
  );
}

function writeProposalsAtomic(
  identityDir: string,
  records: DefinitionProposal[]
): void {
  const staged = stageTextFileAtomic(
    proposalPath(identityDir),
    serializeProposals(records)
  );
  try {
    staged.commit();
  } catch (err) {
    staged.abort();
    throw err;
  }
}

// Single-writer serialization for the proposals file, independent of the
// definition write lock. Same O_EXCL + stale-lock scheme as definition.ts;
// acquisition is async so waiting for another writer never blocks the loop.
const PROPOSALS_LOCK_TIMEOUT_MS = 5000;
const PROPOSALS_LOCK_STALE_MS = 15000;

async function acquireProposalsLock(identityDir: string): Promise<() => void> {
  const lockPath = path.join(identityDir, DEFINITION_PROPOSALS_LOCK_FILENAME);
  const handle = await acquireAsyncLock(lockPath, {
    timeoutMs: PROPOSALS_LOCK_TIMEOUT_MS,
    staleMs: PROPOSALS_LOCK_STALE_MS,
    onTimeout: (lockPath) =>
      proposalInvalid(
        `Timed out waiting for the definition proposals write lock ${lockPath}; another writer is still active.`
      )
  });
  return handle.release;
}

// ---------------------------------------------------------------------------
// Read-side helpers
// ---------------------------------------------------------------------------

function proposalView(
  p: DefinitionProposal,
  currentVersion: number
): ProposalView {
  return {
    ...finalizeProposal(p),
    expired: p.status === "open" && currentVersion !== p.base_version,
  };
}

function selectProposal(
  proposals: DefinitionProposal[],
  pid: string
): DefinitionProposal {
  const exact = proposals.find((p) => p.id === pid);
  if (exact) return exact;
  if (pid.length === 0) throw notFoundError(pid);
  const matches = proposals.filter((p) => p.id.startsWith(pid));
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw proposalInvalid(
      `Proposal id prefix ${JSON.stringify(pid)} is ambiguous (${matches.length} matches); pass the full id.`
    );
  }
  throw notFoundError(pid);
}

function replaceProposal(
  proposals: DefinitionProposal[],
  updated: DefinitionProposal
): DefinitionProposal[] {
  return proposals.map((p) => (p.id === updated.id ? updated : p));
}

function normalizeNote(note: unknown): string | undefined {
  if (note === undefined) return undefined;
  if (typeof note !== "string") {
    throw proposalInvalid("Proposal note must be a string.");
  }
  return note.trim() === "" ? undefined : note;
}

/** List proposals for an identity. Without `all`, only open ones (expired included) are returned. */
export function listDefinitionProposals(
  identityDir: string,
  opts: ListProposalsOptions = {}
): ProposalListResult {
  const dir = path.resolve(identityDir);
  const cfg = loadIdentity(dir);
  const current = describeDefinition(dir, cfg);
  const proposals = loadDefinitionProposals(dir).map((p) =>
    proposalView(p, current.version)
  );
  return {
    current_version: current.version,
    proposals: opts.all ? proposals : proposals.filter((p) => p.status === "open"),
  };
}

/** Read one proposal (full id or unique prefix); throws DEFINITION_PROPOSAL_NOT_FOUND otherwise. */
export function getDefinitionProposal(
  identityDir: string,
  pid: string
): ProposalView {
  return getDefinitionProposalDetail(identityDir, pid).view;
}

/** One identity + history read shared by the RPC handler (D4b P3 duplicate-load fix). */
export function getDefinitionProposalDetail(
  identityDir: string,
  pid: string
): { view: ProposalView; current: ReturnType<typeof describeDefinition> } {
  const dir = path.resolve(identityDir);
  const cfg = loadIdentity(dir);
  const current = describeDefinition(dir, cfg);
  const proposals = loadDefinitionProposals(dir);
  return { view: proposalView(selectProposal(proposals, pid), current.version), current };
}

// ---------------------------------------------------------------------------
// Evidence verification (read-only over the active provider's data)
// ---------------------------------------------------------------------------

interface ActiveProvider {
  kind: "local" | "mcp" | null;
  name?: string;
  dataDir?: string;
}

function activeProvider(identityDir: string): ActiveProvider {
  const cfg = loadProvidersFile(identityDir);
  if (cfg === null || Object.keys(cfg.providers).length === 0) {
    return { kind: null };
  }
  const name = selectProviderName(cfg);
  if (name === null) return { kind: null };
  const provider = cfg.providers[name];
  if (!provider) return { kind: null };
  if (provider.type === "local") {
    return {
      kind: "local",
      name,
      dataDir: provider.data_dir ?? DEFAULT_DATA_DIR,
    };
  }
  return { kind: "mcp", name };
}

function localDataDirAbs(identityDir: string, dataDir: string): string {
  if (path.isAbsolute(dataDir)) {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      `local data_dir must be relative to the identity directory (got "${dataDir}")`
    );
  }
  const segments = dataDir.split(/[\\/]/).filter((s) => s.length > 0);
  if (segments.some((s) => s === "..")) {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      `local data_dir must stay inside the identity directory (got "${dataDir}")`
    );
  }
  return path.resolve(identityDir, dataDir);
}

interface LocalMemoryRecord {
  id?: string;
  text: string;
}

/** Read-only scan of the local provider's data_dir (same *.jsonl view as LocalProvider.recall). */
function readLocalMemoryRecords(dataDirAbs: string): LocalMemoryRecord[] {
  const out: LocalMemoryRecord[] = [];
  let files: string[];
  try {
    files = fs
      .readdirSync(dataDirAbs)
      .filter((f) => f.endsWith(".jsonl"))
      .sort();
  } catch {
    return out; // missing data_dir = no memories, same as an empty local store
  }
  for (const file of files) {
    let content: string;
    try {
      content = fs.readFileSync(path.join(dataDirAbs, file), "utf8");
    } catch {
      continue;
    }
    for (const line of content.split(/\r?\n/)) {
      const trimmed = stripBom(line).trim();
      if (trimmed.length === 0) continue;
      let obj: unknown;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        continue; // skip malformed lines, same as LocalProvider
      }
      if (!isPlainObject(obj)) continue;
      const text = obj["text"];
      if (typeof text !== "string" || text.trim() === "") continue;
      const rec: LocalMemoryRecord = { text };
      if (obj["id"] !== undefined && obj["id"] !== null) {
        const id = String(obj["id"]);
        if (id.length > 0) rec.id = id;
      }
      out.push(rec);
    }
  }
  return out;
}

function localEvidenceFailure(
  records: LocalMemoryRecord[],
  ev: ProposalEvidenceInput
): string | null {
  if (ev.ref !== undefined) {
    const byRef = records.filter((r) => r.id === ev.ref);
    if (byRef.length === 0) {
      return `ref ${JSON.stringify(ev.ref)} does not match any local memory record id.`;
    }
    if (!byRef.some((r) => r.text.includes(ev.quote))) {
      return `quote does not occur in the local memory record referenced by ref ${JSON.stringify(ev.ref)} (ref and quote must hit the same record).`;
    }
    return null;
  }
  if (!records.some((r) => r.text.includes(ev.quote))) {
    return "quote does not occur in any local memory record (give a verbatim substring, optionally with a ref id).";
  }
  return null;
}

/**
 * Whitespace-folded comparison: models routinely alter spaces / newlines when
 * copying a quote, so runs of whitespace are collapsed and the ends trimmed.
 * Nothing else may differ — the quote must otherwise be verbatim.
 */
export function normalizeTranscriptText(s: string): string {
  return s.replace(/\s+/gu, " ").trim();
}

const TRANSCRIPT_SEGMENT_RE = /^\[m(\d+)\s+[^\]\n]*\](.*)$/;

/**
 * Split a transcript into its `[mN role] text` segments. A segment runs from
 * its header line to the next header; continuation lines belong to the
 * current segment. Returns null when no segment header exists at all.
 */
function transcriptSegments(transcript: string): Map<number, string> | null {
  const segments = new Map<number, string>();
  let current: { n: number; parts: string[] } | null = null;
  for (const line of transcript.split(/\r?\n/)) {
    const m = TRANSCRIPT_SEGMENT_RE.exec(line);
    if (m !== null) {
      if (current !== null) segments.set(current.n, current.parts.join("\n"));
      current = { n: Number(m[1]), parts: [m[2] ?? ""] };
    } else if (current !== null) {
      current.parts.push(line);
    }
  }
  if (current !== null) segments.set(current.n, current.parts.join("\n"));
  return segments.size === 0 ? null : segments;
}

/**
 * Check one quote against a transcript. Without `ref` the normalized quote
 * must be a substring of the normalized transcript; with `ref` ("mN") it
 * must also occur inside segment N. Returns a failure message or null.
 */
export function transcriptEvidenceFailure(
  transcript: string,
  quote: string,
  ref?: string
): string | null {
  if (ref !== undefined) {
    const m = /^m(\d+)$/.exec(ref);
    const n = m === null ? NaN : Number(m[1]);
    const segments = transcriptSegments(transcript);
    const segment = segments?.get(n);
    if (segment === undefined) {
      return `ref ${JSON.stringify(ref)} does not match any transcript segment.`;
    }
    if (!normalizeTranscriptText(segment).includes(normalizeTranscriptText(quote))) {
      return `quote does not occur in transcript segment ${ref} (ref and quote must hit the same segment).`;
    }
    return null;
  }
  if (!normalizeTranscriptText(transcript).includes(normalizeTranscriptText(quote))) {
    return "quote does not occur in the transcript (give a verbatim substring, optionally with a ref like m12).";
  }
  return null;
}

/**
 * Local provider: verify every evidence entry against the identity's local
 * *.jsonl store (read-only); any miss rejects the whole proposal.
 * MCP provider (or no provider configured): existence cannot be checked, so
 * every entry is honestly recorded as verified:false — never as verified:true.
 * Entries with `source === "transcript"` are verified against the supplied
 * transcript regardless of provider; a missing transcript is an error because
 * such an entry could never be marked verified.
 */
function verifyEvidence(
  identityDir: string,
  evidence: ProposalEvidenceInput[],
  transcript?: string
): ProposalEvidence[] {
  const provider = activeProvider(identityDir);
  const localRecords =
    provider.kind === "local"
      ? readLocalMemoryRecords(localDataDirAbs(identityDir, provider.dataDir!))
      : null;
  return evidence.map((ev, i) => {
    if (ev.source === TRANSCRIPT_EVIDENCE_SOURCE) {
      if (transcript === undefined) {
        throw proposalInvalid(
          `evidence[${i}] has source "${TRANSCRIPT_EVIDENCE_SOURCE}" but no transcript was supplied; it cannot be verified. No proposal was created.`
        );
      }
      const failure = transcriptEvidenceFailure(transcript, ev.quote, ev.ref);
      if (failure !== null) {
        throw proposalInvalid(
          `evidence[${i}] could not be verified against the transcript: ${failure} No proposal was created.`
        );
      }
      return finalizeEvidence(ev, true);
    }
    if (localRecords !== null) {
      const failure = localEvidenceFailure(localRecords, ev);
      if (failure !== null) {
        throw proposalInvalid(
          `evidence[${i}] could not be verified against local memory: ${failure} No proposal was created.`
        );
      }
      return finalizeEvidence(ev, true);
    }
    return finalizeEvidence(ev, false);
  });
}

// ---------------------------------------------------------------------------
// Lifecycle: suggest / accept / reject
// ---------------------------------------------------------------------------

/**
 * Create an open proposal. Does not touch identity.json or definition-history.jsonl.
 * Dedupe: identical to current definition → DEFINITION_PROPOSAL_DUPLICATE;
 * identical to another open proposal → DEFINITION_PROPOSAL_DUPLICATE (names the
 * existing pid); identical to a rejected proposal → allowed with a warning.
 */
export async function suggestDefinitionProposal(
  identityDir: string,
  input: SuggestProposalInput
): Promise<SuggestProposalResult> {
  const dir = path.resolve(identityDir);
  const author = input.author;
  if (author !== "user" && author !== "agent") {
    throw proposalInvalid(
      `proposal author must be "user" or "agent", got ${JSON.stringify(author)}`
    );
  }
  if (typeof input.text !== "string" || effectiveDefinition(input.text) === "") {
    throw proposalInvalid("Proposal text must not be empty.");
  }
  const text = input.text;
  const evidence = parseProposalEvidence(input.evidence);
  let reason: string | undefined;
  if (input.reason !== undefined) {
    if (typeof input.reason !== "string") {
      throw proposalInvalid("Proposal reason must be a string.");
    }
    if (input.reason.trim() !== "") reason = input.reason;
  }
  let originSession: string | undefined;
  if (input.session !== undefined) {
    if (typeof input.session !== "string") {
      throw proposalInvalid("Proposal session must be a string.");
    }
    if (input.session.trim() !== "") originSession = input.session;
  }
  // Fail fast with IDENTITY_MISSING before reading provider data or locking.
  loadIdentity(dir);
  const verifiedEvidence = verifyEvidence(dir, evidence, input.transcript);
  const release = await acquireProposalsLock(dir);
  try {
    const proposals = loadDefinitionProposals(dir);
    const cfg = loadIdentity(dir);
    const current = describeDefinition(dir, cfg);
    const warnings: string[] = [];
    if (text === current.definition) {
      throw duplicateError(
        `Proposal text is identical to the current definition (version ${current.version}); nothing was created.`
      );
    }
    for (const other of proposals) {
      if (other.status === "open" && other.text === text) {
        throw duplicateError(
          `An open proposal with identical text already exists: ${other.id}. Review or reject it instead of creating a duplicate.`
        );
      }
    }
    for (const other of proposals) {
      if (other.status === "rejected" && other.text === text) {
        warnings.push(
          `DEFINITION_PROPOSAL_PREVIOUSLY_REJECTED: identical text was rejected in proposal ${other.id}; the new proposal was created anyway.`
        );
      }
    }
    const openCount = proposals.filter((p) => p.status === "open").length;
    if (openCount >= MAX_OPEN_PROPOSALS) {
      throw proposalInvalid(
        `Too many open proposals (${openCount}/${MAX_OPEN_PROPOSALS}); accept or reject existing proposals before creating another.`
      );
    }
    const record: DefinitionProposal = finalizeProposal({
      id: uuidv7(),
      at: new Date().toISOString(),
      author,
      base_version: current.version,
      text,
      ...(reason !== undefined ? { reason } : {}),
      evidence: verifiedEvidence,
      status: "open",
      decided_by: "user",
      ...(originSession !== undefined ? { origin_session: originSession } : {}),
    });
    writeProposalsAtomic(dir, [...proposals, record]);
    return { proposal: proposalView(record, current.version), warnings };
  } finally {
    release();
  }
}

/**
 * Accept an open proposal: the ONLY lifecycle operation that writes
 * identity.json / definition-history.jsonl (through setDefinition, with
 * author = the proposal's author and expectVersion = base_version).
 *
 * Crash window reconciliation: if the definition was already applied
 * (current == base_version + 1 and the last history record's reason mentions
 * this proposal id and carries the same text) but the proposal record still
 * says open, only the proposal record is updated — setDefinition is not called.
 */
export async function acceptDefinitionProposal(
  identityDir: string,
  pid: string,
  opts: DecideProposalOptions = {}
): Promise<AcceptProposalResult> {
  const dir = path.resolve(identityDir);
  loadIdentity(dir);
  const note = normalizeNote(opts.note);
  const release = await acquireProposalsLock(dir);
  try {
    const cfg = loadIdentity(dir);
    const current = describeDefinition(dir, cfg);
    const proposals = loadDefinitionProposals(dir);
    const target = selectProposal(proposals, pid);
    if (target.status === "accepted") {
      throw proposalInvalid(`Proposal ${target.id} is already accepted.`);
    }
    if (target.status === "rejected") {
      throw proposalInvalid(
        `Proposal ${target.id} was rejected and cannot be accepted.`
      );
    }
    const history = loadDefinitionHistory(dir);
    const last = history[history.length - 1];
    const expectedNext = target.base_version + 1;
    const marker = `accepted proposal ${target.id}`;
    const alreadyApplied =
      current.version === expectedNext &&
      last !== undefined &&
      last.reason !== undefined &&
      last.reason.startsWith(marker) &&
      last.text === target.text;
    if (alreadyApplied && last !== undefined) {
      const reconciled: DefinitionProposal = {
        ...target,
        status: "accepted",
        decided_by: "user",
        decided_at: new Date().toISOString(),
        ...(note !== undefined ? { note } : {}),
        applied_version: expectedNext,
      };
      writeProposalsAtomic(dir, replaceProposal(proposals, reconciled));
      return {
        proposal: proposalView(reconciled, current.version),
        definition: last,
        reconciled: true,
      };
    }
    if (current.version !== target.base_version) {
      throw new AgentIdentityError(
        "DEFINITION_VERSION_CONFLICT",
        `Proposal ${target.id} is expired: it was based on definition version ${target.base_version}, but the current definition version is ${current.version}. Nothing was written; re-suggest against the current version (reject this proposal first if you want to resubmit the same text).`
      );
    }
    const reason = note !== undefined ? `${marker}: ${note}` : marker;
    let record: DefinitionVersion;
    try {
      record = await setDefinition(dir, {
        author: target.author,
        expectVersion: target.base_version,
        reason,
        text: target.text,
      });
    } catch (err) {
      if (
        err instanceof AgentIdentityError &&
        err.code === "DEFINITION_VERSION_CONFLICT"
      ) {
        throw new AgentIdentityError(
          "DEFINITION_VERSION_CONFLICT",
          `Proposal ${target.id} could not be applied: ${err.message} Re-suggest against the current definition version.`
        );
      }
      throw err;
    }
    const updated: DefinitionProposal = {
      ...target,
      status: "accepted",
      decided_by: "user",
      decided_at: new Date().toISOString(),
      ...(note !== undefined ? { note } : {}),
      applied_version: record.version,
    };
    // If this rewrite fails, the record stays open on disk; retrying accept
    // hits the reconciliation branch above and only fills in the record.
    writeProposalsAtomic(dir, replaceProposal(proposals, updated));
    return {
      proposal: proposalView(updated, record.version),
      definition: record,
      reconciled: false,
    };
  } finally {
    release();
  }
}

/**
 * Reject an open proposal (expired ones may be rejected too). Never touches
 * identity.json / definition-history.jsonl.
 */
export async function rejectDefinitionProposal(
  identityDir: string,
  pid: string,
  opts: DecideProposalOptions = {}
): Promise<RejectProposalResult> {
  const dir = path.resolve(identityDir);
  loadIdentity(dir);
  const note = normalizeNote(opts.note);
  const release = await acquireProposalsLock(dir);
  try {
    const cfg = loadIdentity(dir);
    const current = describeDefinition(dir, cfg);
    const proposals = loadDefinitionProposals(dir);
    const target = selectProposal(proposals, pid);
    if (target.status === "rejected") {
      throw proposalInvalid(`Proposal ${target.id} is already rejected.`);
    }
    if (target.status === "accepted") {
      throw proposalInvalid(
        `Proposal ${target.id} was already accepted and cannot be rejected.`
      );
    }
    const updated: DefinitionProposal = {
      ...target,
      status: "rejected",
      decided_by: "user",
      decided_at: new Date().toISOString(),
      ...(note !== undefined ? { note } : {}),
    };
    writeProposalsAtomic(dir, replaceProposal(proposals, updated));
    return { proposal: proposalView(updated, current.version) };
  } finally {
    release();
  }
}
