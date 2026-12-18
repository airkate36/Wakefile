/**
 * `wakefile candidates` — CLI over the candidate inbox (src/candidate.ts).
 *
 * Phase A exposes list / show / accept / reject / ingest. `ingest` takes the
 * already-distilled candidate list (the model output) plus the transcript its
 * quotes are checked against; transcript capture is Phase B, so this is the
 * manual/test entry point until then.
 */
import fs from "node:fs";
import { resolvePaths } from "../config.js";
import {
  CANDIDATE_KINDS,
  MAX_CANDIDATE_ITEMS_DEFAULT,
  decideCandidate,
  getCandidate,
  ingestCandidates,
  listCandidates,
  type Candidate,
  type CandidateKind,
  type CandidateOrigin,
} from "../candidate.js";
import { AgentIdentityError } from "../errors.js";
import { resolveIdentityDir } from "../identity.js";
import { parseArgs, opt } from "../util/args.js";
import { parseJsonText } from "../util/fs.js";
import { truncateCodePoints } from "../util/text.js";

const PREVIEW_CODE_POINTS = 100;

const USAGE = `Usage:
  wakefile candidates list <id|path> [--kind memory|soul] [--all] [--json]
  wakefile candidates show <id|path> <cid> [--json]
  wakefile candidates accept <id|path> <cid> [--note <text>] [--json]
  wakefile candidates reject <id|path> <cid> [--note <text>] [--json]
  wakefile candidates ingest <id|path> (--items <json> | --items-file <path>) (--transcript <text> | --transcript-file <path>) [--session <sid>] [--origin distill|manual] [--kind memory|soul] [--window <from>-<to>] [--max-items <n>] [--json]
  wakefile candidate <id|path> <cid> [--json]        (same as: candidates show)

Notes:
  candidates live in identityDir/candidates.jsonl (open: memory <= 50, soul <= 20) and are never exported or injected into a prompt.
  every candidate carries verbatim quotes from the transcript; ingest checks each quote against --transcript and drops the item on a miss.
  accept is the ONLY write point: memory -> provider remember (idempotency key candidate:<cid>); soul -> versioned store (soul/active.json + soul/history.jsonl). reject only flips status.
  --items takes a JSON array (or {"candidates":[...]}) of {kind: memory|soul|definition, text, evidence: [{quote, ref?}], reason?}; kind "definition" items become definition proposals, not candidates.
  ingest never writes to memory, soul/ or persona; dropped items are reported with a reason and nothing is retried silently.`;

function assertKnownOptions(
  options: Record<string, string | true>,
  allowed: string[]
): void {
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key)) {
      throw new AgentIdentityError("INVALID_ARGS", `Unknown option: --${key}\n${USAGE}`);
    }
  }
}

function resolveDir(arg: string): string {
  return resolveIdentityDir(arg, resolvePaths().identitiesDir);
}

function requirePositional(positionals: string[], count: number, usage: string): string[] {
  if (positionals.length !== count) {
    throw new AgentIdentityError("INVALID_ARGS", `${usage}\n${USAGE}`);
  }
  return positionals;
}

function parseKind(options: Record<string, string | true>): CandidateKind | undefined {
  const raw = opt(options, "kind");
  if (raw === undefined) return undefined;
  if (!(CANDIDATE_KINDS as readonly string[]).includes(raw)) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `--kind must be one of ${CANDIDATE_KINDS.join("|")}, got ${JSON.stringify(raw)}`
    );
  }
  return raw as CandidateKind;
}

function parseOrigin(options: Record<string, string | true>): CandidateOrigin {
  const raw = opt(options, "origin") ?? "distill";
  if (raw !== "distill" && raw !== "manual") {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `--origin must be "distill" or "manual", got ${JSON.stringify(raw)}`
    );
  }
  return raw;
}

function readStdin(): string {
  return fs.readFileSync(0, "utf8");
}

function readTextSource(
  options: Record<string, string | true>,
  inlineFlag: string,
  fileFlag: string
): string {
  const inline = opt(options, inlineFlag);
  const file = opt(options, fileFlag);
  if ((inline === undefined) === (file === undefined)) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `Exactly one source is required: --${inlineFlag} <text> or --${fileFlag} <path>.`
    );
  }
  if (inline !== undefined) return inline;
  try {
    return file === "-" ? readStdin() : fs.readFileSync(file!, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new AgentIdentityError("INVALID_ARGS", `Cannot read file ${file}: ${msg}`);
  }
}

function parseWindow(options: Record<string, string | true>): { from: number; to: number } | undefined {
  const raw = opt(options, "window");
  if (raw === undefined) return undefined;
  const m = /^(\d+)-(\d+)$/.exec(raw);
  if (m === null) {
    throw new AgentIdentityError("INVALID_ARGS", `--window must look like <from>-<to> (e.g. 12-40), got ${JSON.stringify(raw)}`);
  }
  const from = Number(m[1]);
  const to = Number(m[2]);
  if (from > to) {
    throw new AgentIdentityError("INVALID_ARGS", `--window from must be <= to, got ${raw}`);
  }
  return { from, to };
}

function parseMaxItems(options: Record<string, string | true>): number {
  const raw = opt(options, "max-items");
  if (raw === undefined) return MAX_CANDIDATE_ITEMS_DEFAULT;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) {
    throw new AgentIdentityError("INVALID_ARGS", `--max-items must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return Number(raw);
}

function describeApplied(c: Candidate): string {
  if (c.applied === undefined) return "not applied";
  if ("soul_version" in c.applied) return `soul -> v${c.applied.soul_version}`;
  if ("path" in c.applied) return `soul -> ${c.applied.path}`;
  return `memory -> provider ${c.applied.provider}${c.applied.id !== undefined ? ` (id ${c.applied.id})` : ""}`;
}

function printCandidate(c: Candidate): void {
  const notes: string[] = [];
  if (c.reason !== undefined) notes.push(`reason: ${c.reason}`);
  if (c.origin_session !== undefined) notes.push(`origin_session: ${c.origin_session}`);
  if (c.window !== undefined) notes.push(`window: ${c.window.from}-${c.window.to} digest=${c.window.digest.slice(0, 12)}`);
  if (c.decided_at !== undefined) notes.push(`decided_at: ${c.decided_at}`);
  if (c.note !== undefined) notes.push(`note: ${c.note}`);
  if (c.applied !== undefined) notes.push(`applied: ${describeApplied(c)}`);
  process.stdout.write(
    [
      `candidate ${c.id}`,
      `  status=${c.status} kind=${c.kind} author=${c.author} origin=${c.origin} at=${c.at}`,
      ...notes.map((n) => `  ${n}`),
      `  text: ${c.text}`,
      ...c.evidence.map((e, i) => `  evidence[${i}]${e.ref !== undefined ? ` ${e.ref}` : ""} (${e.source}, verified=${e.verified}): ${e.quote}`),
    ].join("\n") + "\n"
  );
}

function preview(c: Candidate): string {
  return truncateCodePoints(c.text.replace(/\s+/gu, " "), PREVIEW_CODE_POINTS);
}

async function cmdList(argv: string[]): Promise<number> {
  const { positionals, options } = parseArgs(argv, ["kind"]);
  assertKnownOptions(options, ["kind", "all", "json"]);
  requirePositional(positionals, 1, "Usage: wakefile candidates list <id|path> [--kind memory|soul] [--all] [--json]");
  const list = await listCandidates(resolveDir(positionals[0]!), {
    kind: parseKind(options),
    includeDecided: options["all"] === true,
  });
  if (options["json"] === true) {
    process.stdout.write(JSON.stringify({ candidates: list }, null, 2) + "\n");
    return 0;
  }
  process.stdout.write(`candidates: ${list.length}\n`);
  for (const c of list) {
    process.stdout.write(`${c.id}  ${c.status}  ${c.kind}  evidence=${c.evidence.length}  ${preview(c)}\n`);
  }
  return 0;
}

async function cmdShow(argv: string[]): Promise<number> {
  const { positionals, options } = parseArgs(argv, []);
  assertKnownOptions(options, ["json"]);
  requirePositional(positionals, 2, "Usage: wakefile candidates show <id|path> <cid> [--json]");
  const c = await getCandidate(resolveDir(positionals[0]!), positionals[1]!);
  if (options["json"] === true) {
    process.stdout.write(JSON.stringify({ candidate: c }, null, 2) + "\n");
  } else {
    printCandidate(c);
  }
  return 0;
}

async function cmdDecide(argv: string[], action: "accept" | "reject"): Promise<number> {
  const { positionals, options } = parseArgs(argv, ["note"]);
  assertKnownOptions(options, ["note", "json"]);
  requirePositional(positionals, 2, `Usage: wakefile candidates ${action} <id|path> <cid> [--note <text>] [--json]`);
  const result = await decideCandidate(resolveDir(positionals[0]!), positionals[1]!, {
    action,
    ...(opt(options, "note") !== undefined ? { note: opt(options, "note")! } : {}),
  });
  for (const w of result.warnings) process.stderr.write(`${w}\n`);
  if (options["json"] === true) {
    process.stdout.write(JSON.stringify({ candidate: result.candidate, warnings: result.warnings }, null, 2) + "\n");
    return 0;
  }
  process.stdout.write(
    `candidate ${result.candidate.id} ${result.action === "accept" ? "accepted" : "rejected"} (${describeApplied(result.candidate)})\n`
  );
  return 0;
}

async function cmdIngest(argv: string[]): Promise<number> {
  const { positionals, options } = parseArgs(argv, [
    "items",
    "items-file",
    "transcript",
    "transcript-file",
    "session",
    "origin",
    "kind",
    "window",
    "max-items",
  ]);
  assertKnownOptions(options, [
    "items",
    "items-file",
    "transcript",
    "transcript-file",
    "session",
    "origin",
    "kind",
    "window",
    "max-items",
    "json",
  ]);
  requirePositional(
    positionals,
    1,
    "Usage: wakefile candidates ingest <id|path> (--items <json> | --items-file <path>) (--transcript <text> | --transcript-file <path>) [--session <sid>] [--origin distill|manual] [--kind memory|soul] [--window <from>-<to>] [--max-items <n>] [--json]"
  );
  const itemsRaw = readTextSource(options, "items", "items-file");
  let items: unknown;
  try {
    items = parseJsonText(itemsRaw);
  } catch (err) {
    throw new AgentIdentityError(
      "CANDIDATE_INVALID",
      `--items is not valid JSON: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const transcript = readTextSource(options, "transcript", "transcript-file");
  const session = opt(options, "session");
  const result = await ingestCandidates(resolveDir(positionals[0]!), {
    items,
    transcript,
    ...(session !== undefined ? { session } : {}),
    origin: parseOrigin(options),
    kind: parseKind(options),
    window: parseWindow(options),
    maxItems: parseMaxItems(options),
  });
  for (const w of result.warnings) process.stderr.write(`${w}\n`);
  if (options["json"] === true) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return 0;
  }
  process.stdout.write(`candidates ingested: added=${result.added} dropped=${result.dropped.length}\n`);
  for (const d of result.dropped) {
    process.stdout.write(`  item ${d.index}: ${d.reason} — ${d.detail}\n`);
  }
  return 0;
}

export async function run(argv: string[]): Promise<number | void> {
  const sub = argv[0];
  if (sub === undefined || sub === "--help" || sub === "-h" || sub === "help") {
    console.log(USAGE);
    return 0;
  }
  const rest = argv.slice(1);
  if (sub === "list") return cmdList(rest);
  if (sub === "show") return cmdShow(rest);
  if (sub === "accept") return cmdDecide(rest, "accept");
  if (sub === "reject") return cmdDecide(rest, "reject");
  if (sub === "ingest") return cmdIngest(rest);
  throw new AgentIdentityError("INVALID_ARGS", `Unknown candidates subcommand: ${sub}\n${USAGE}`);
}
