import fs from "node:fs";
import { resolvePaths } from "../config.js";
import { AgentIdentityError } from "../errors.js";
import {
  DEFINITION_SOFT_LIMIT,
  definitionSoftLimitWarning,
  describeDefinition,
  loadDefinitionHistory,
  revertDefinition,
  setDefinition,
  type DefinitionAuthor,
  type DefinitionVersion,
} from "../definition.js";
import {
  MAX_EVIDENCE_QUOTE_CODE_POINTS,
  MAX_OPEN_PROPOSALS,
  acceptDefinitionProposal,
  getDefinitionProposal,
  listDefinitionProposals,
  rejectDefinitionProposal,
  suggestDefinitionProposal,
  type ProposalView,
} from "../definition-proposal.js";
import { loadIdentity, resolveIdentityDir } from "../identity.js";
import { codePointLength, truncateCodePoints } from "../util/text.js";
import { parseArgs, opt } from "../util/args.js";
import { parseJsonText } from "../util/fs.js";

const HISTORY_PREVIEW_CHARS = 200;

const USAGE = `Usage:
  agent-id define show <id|path> [--json]
  agent-id define set <id|path> --author user|agent --expect-version <n> [--reason <text>] (--text <text> | --file <path> | --stdin) [--json]
  agent-id define history <id|path> [--json]
  agent-id define revert <id|path> <version> --author user|agent --expect-version <n> [--reason <text>] [--json]
  agent-id define suggest <id|path> --author user|agent (--text <text> | --file <path> | --stdin) (--evidence <json> | --evidence-file <path>) [--reason <text>] [--session <sid>] [--transcript <text> | --transcript-file <path>] [--json]
  agent-id define proposals <id|path> [--all] [--json]
  agent-id define proposal <id|path> <pid> [--json]
  agent-id define accept <id|path> <pid> [--note <text>] [--json]
  agent-id define reject <id|path> <pid> [--note <text>] [--json]

Notes:
  definition is stored inline in identity.json (max ${DEFINITION_SOFT_LIMIT} Unicode code points is a soft cap: longer text is kept and warned).
  history is identityDir/definition-history.jsonl; version 0 means "empty".
  --expect-version is mandatory: pass the current version (0 before the first write); conflicts fail with DEFINITION_VERSION_CONFLICT and write nothing.
  --file - reads the file contents from stdin; --text keeps the value exactly as given.
  propose flow: proposals live in identityDir/definition-proposals.jsonl (max ${MAX_OPEN_PROPOSALS} open). suggest/proposals/proposal/reject never touch identity.json or definition-history.jsonl.
  accept is the ONLY write point: it requires an open proposal whose base_version equals the current version and applies it via define set semantics.
  --evidence / --evidence-file take a JSON array of {quote, ref?, source?, at?} (at least 2 different quotes, each <= ${MAX_EVIDENCE_QUOTE_CODE_POINTS} code points).
  evidence entries with source "transcript" are verified against --transcript / --transcript-file (lines like "[m12 user] text"); the transcript itself is never stored.
  With the local provider every entry is verified against the identity's local memory (verified:true); with MCP (or no provider) evidence is only recorded (verified:false).`;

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

function parseExpectVersion(options: Record<string, string | true>): number {
  const raw = opt(options, "expect-version");
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      "--expect-version <n> is required and must be a non-negative integer."
    );
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `--expect-version is out of range: ${raw}`
    );
  }
  return n;
}

function parseAuthor(options: Record<string, string | true>): DefinitionAuthor {
  const raw = opt(options, "author");
  if (raw !== "user" && raw !== "agent") {
    throw new AgentIdentityError(
      "DEFINITION_INVALID",
      `--author must be "user" or "agent", got ${JSON.stringify(raw)}`
    );
  }
  return raw;
}

function readStdin(): string {
  return fs.readFileSync(0, "utf8");
}

function readDefinitionSource(options: Record<string, string | true>): string {
  const hasText = options["text"] !== undefined;
  const hasFile = options["file"] !== undefined;
  const hasStdin = options["stdin"] === true;
  const count = (hasText ? 1 : 0) + (hasFile ? 1 : 0) + (hasStdin ? 1 : 0);
  if (count !== 1) {
    throw new AgentIdentityError(
      "DEFINITION_INVALID",
      "Exactly one definition source is required: --text <text>, --file <path>, or --stdin."
    );
  }
  if (hasText) return opt(options, "text") as string;
  if (hasStdin) return readStdin();
  const file = opt(options, "file") as string;
  if (file === "-") return readStdin();
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    throw new AgentIdentityError(
      "DEFINITION_INVALID",
      `Cannot read definition file ${file}: ${(err as Error).message}`
    );
  }
}

function readEvidenceSource(options: Record<string, string | true>): unknown {
  const inline = opt(options, "evidence");
  const file = opt(options, "evidence-file");
  if ((inline !== undefined ? 1 : 0) + (file !== undefined ? 1 : 0) !== 1) {
    throw new AgentIdentityError(
      "DEFINITION_PROPOSAL_INVALID",
      "Exactly one evidence source is required: --evidence <json> or --evidence-file <path>."
    );
  }
  let raw: string;
  if (inline !== undefined) {
    raw = inline;
  } else {
    const p = file as string;
    try {
      raw = p === "-" ? readStdin() : fs.readFileSync(p, "utf8");
    } catch (err) {
      throw new AgentIdentityError(
        "DEFINITION_PROPOSAL_INVALID",
        `Cannot read evidence file ${p}: ${(err as Error).message}`
      );
    }
  }
  try {
    return parseJsonText(raw) as unknown;
  } catch (err) {
    throw new AgentIdentityError(
      "DEFINITION_PROPOSAL_INVALID",
      `Evidence is not valid JSON: ${(err as Error).message}`
    );
  }
}

function formatEvidenceLines(p: ProposalView): string[] {
  const lines: string[] = [];
  p.evidence.forEach((ev, i) => {
    const marks = [`${i + 1}.`];
    marks.push(ev.verified ? "[verified]" : "[unverified]");
    if (ev.ref !== undefined) marks.push(`ref=${ev.ref}`);
    if (ev.source !== undefined) marks.push(`source=${ev.source}`);
    if (ev.at !== undefined) marks.push(`at=${ev.at}`);
    lines.push(marks.join(" "));
    for (const ln of ev.quote.split("\n")) lines.push(`     > ${ln}`);
  });
  return lines;
}

function proposalStatusLabel(p: ProposalView): string {
  return p.status === "open" && p.expired ? "expired" : p.status;
}

function writeProposalDetail(
  p: ProposalView,
  currentVersion: number,
  currentDefinition: string
): void {
  const lines: string[] = [];
  lines.push(`proposal ${p.id}`);
  lines.push(
    `  status=${proposalStatusLabel(p)}  author=${p.author}  base_version=${p.base_version}  current_version=${currentVersion}`
  );
  lines.push(`  at=${p.at}  decided_by=${p.decided_by}`);
  if (p.decided_at !== undefined) lines.push(`  decided_at=${p.decided_at}`);
  if (p.applied_version !== undefined) {
    lines.push(`  applied_version=${p.applied_version}`);
  }
  if (p.origin_session !== undefined) {
    lines.push(`  origin_session=${p.origin_session}`);
  }
  lines.push(`  reason: ${p.reason ?? "(none)"}`);
  lines.push(`  evidence (${p.evidence.length}):`);
  lines.push(...formatEvidenceLines(p));
  if (p.note !== undefined) lines.push(`  note: ${p.note}`);
  lines.push("  --- current definition ---");
  if (currentDefinition === "") lines.push("  (empty)");
  else lines.push(...currentDefinition.split("\n").map((ln) => `  ${ln}`));
  if (p.status === "open" && p.expired) {
    lines.push("  (proposal expired: re-suggest against the current version)");
  }
  lines.push("  --- proposed definition ---");
  lines.push(...p.text.split("\n").map((ln) => `  ${ln}`));
  process.stdout.write(lines.join("\n") + "\n");
}

async function cmdSuggest(argv: string[]): Promise<number> {
  const { positionals, options } = parseArgs(argv, [
    "author",
    "text",
    "file",
    "evidence",
    "evidence-file",
    "reason",
    "session",
    "transcript",
    "transcript-file",
  ]);
  assertKnownOptions(options, [
    "author",
    "text",
    "file",
    "stdin",
    "evidence",
    "evidence-file",
    "reason",
    "session",
    "transcript",
    "transcript-file",
    "json",
  ]);
  if (positionals.length !== 1) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `Usage: agent-id define suggest <id|path> --author user|agent (--text <text> | --file <path> | --stdin) (--evidence <json> | --evidence-file <path>) [--reason <text>] [--session <sid>] [--transcript <text> | --transcript-file <path>] [--json]\n${USAGE}`
    );
  }
  const dir = resolveDir(positionals[0]!);
  const author = parseAuthor(options);
  let text: string;
  try {
    text = readDefinitionSource(options);
  } catch (err) {
    if (
      err instanceof AgentIdentityError &&
      err.code === "DEFINITION_INVALID"
    ) {
      throw new AgentIdentityError("DEFINITION_PROPOSAL_INVALID", err.message);
    }
    throw err;
  }
  const evidence = readEvidenceSource(options);
  const reason = opt(options, "reason");
  const session = opt(options, "session");
  const transcript = readTranscriptSource(options);
  const result = await suggestDefinitionProposal(dir, {
    author,
    text,
    evidence,
    ...(reason !== undefined ? { reason } : {}),
    ...(session !== undefined ? { session } : {}),
    ...(transcript !== undefined ? { transcript } : {}),
  });
  warnSoftLimit(result.proposal.text);
  for (const w of result.warnings) process.stderr.write(`${w}\n`);
  if (options["json"] === true) {
    process.stdout.write(
      JSON.stringify(
        { proposal: result.proposal, warnings: result.warnings },
        null,
        2
      ) + "\n"
    );
  } else {
    const p = result.proposal;
    process.stdout.write(
      `definition proposal created: ${p.id} (author=${p.author}, base_version=${p.base_version}, evidence=${p.evidence.length}, verified=${p.evidence.every((e) => e.verified)})\n`
    );
  }
  return 0;
}

/** --transcript <text> | --transcript-file <path> | --transcript-file - (stdin). */
function readTranscriptSource(options: Record<string, string | true>): string | undefined {
  const inline = opt(options, "transcript");
  const file = opt(options, "transcript-file");
  if (inline !== undefined && file !== undefined) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      "Pass either --transcript <text> or --transcript-file <path>, not both."
    );
  }
  if (inline !== undefined) return inline;
  if (file === undefined) return undefined;
  try {
    return file === "-" ? readStdin() : fs.readFileSync(file, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new AgentIdentityError("INVALID_ARGS", `Cannot read transcript file ${file}: ${msg}`);
  }
}

function cmdProposals(argv: string[]): number {
  const { positionals, options } = parseArgs(argv, []);
  assertKnownOptions(options, ["all", "json"]);
  if (positionals.length !== 1) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `Usage: agent-id define proposals <id|path> [--all] [--json]\n${USAGE}`
    );
  }
  const dir = resolveDir(positionals[0]!);
  const result = listDefinitionProposals(dir, { all: options["all"] === true });
  if (options["json"] === true) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return 0;
  }
  if (result.proposals.length === 0) {
    process.stdout.write("(no definition proposals)\n");
    return 0;
  }
  for (const p of result.proposals) {
    const meta = [
      p.id,
      proposalStatusLabel(p),
      `author=${p.author}`,
      `base_version=${p.base_version}`,
      p.at,
    ];
    if (p.applied_version !== undefined) meta.push(`applied_version=${p.applied_version}`);
    process.stdout.write(meta.join("  ") + "\n");
    process.stdout.write(`    ${p.text.split("\n")[0]!.slice(0, 120)}\n`);
  }
  return 0;
}

function cmdProposal(argv: string[]): number {
  const { positionals, options } = parseArgs(argv, []);
  assertKnownOptions(options, ["json"]);
  if (positionals.length !== 2) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `Usage: agent-id define proposal <id|path> <pid> [--json]\n${USAGE}`
    );
  }
  const dir = resolveDir(positionals[0]!);
  const pid = positionals[1]!;
  // JSON: the full view plus the current definition/version for side-by-side review.
  const cfg = loadIdentity(dir);
  const info = describeDefinition(dir, cfg);
  const p = getDefinitionProposal(dir, pid);
  warnSoftLimit(p.text);
  if (options["json"] === true) {
    process.stdout.write(
      JSON.stringify(
        {
          proposal: p,
          current_version: info.version,
          current_definition: info.definition,
        },
        null,
        2
      ) + "\n"
    );
  } else {
    writeProposalDetail(p, info.version, info.definition);
  }
  return 0;
}

async function cmdAccept(argv: string[]): Promise<number> {
  const { positionals, options } = parseArgs(argv, ["note"]);
  assertKnownOptions(options, ["note", "json"]);
  if (positionals.length !== 2) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `Usage: agent-id define accept <id|path> <pid> [--note <text>] [--json]\n${USAGE}`
    );
  }
  const dir = resolveDir(positionals[0]!);
  const note = opt(options, "note");
  const res = await acceptDefinitionProposal(dir, positionals[1]!, {
    ...(note !== undefined ? { note } : {}),
  });
  warnSoftLimit(res.definition.text);
  const cfg = loadIdentity(dir);
  if (options["json"] === true) {
    process.stdout.write(
      JSON.stringify(
        {
          identity_id: cfg.id,
          version: res.definition.version,
          at: res.definition.at,
          author: res.definition.author,
          reason: res.definition.reason ?? "",
          definition: res.definition.text,
          proposal: res.proposal,
          reconciled: res.reconciled,
        },
        null,
        2
      ) + "\n"
    );
  } else {
    process.stdout.write(
      `definition updated: ${cfg.id} version ${res.definition.version} (author=${res.definition.author}, proposal=${res.proposal.id}${res.reconciled ? ", reconciled" : ""})\n`
    );
  }
  return 0;
}

async function cmdReject(argv: string[]): Promise<number> {
  const { positionals, options } = parseArgs(argv, ["note"]);
  assertKnownOptions(options, ["note", "json"]);
  if (positionals.length !== 2) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `Usage: agent-id define reject <id|path> <pid> [--note <text>] [--json]\n${USAGE}`
    );
  }
  const dir = resolveDir(positionals[0]!);
  const note = opt(options, "note");
  const res = await rejectDefinitionProposal(dir, positionals[1]!, {
    ...(note !== undefined ? { note } : {}),
  });
  if (options["json"] === true) {
    process.stdout.write(
      JSON.stringify({ proposal: res.proposal }, null, 2) + "\n"
    );
  } else {
    process.stdout.write(
      `definition proposal rejected: ${res.proposal.id} (by user)\n`
    );
  }
  return 0;
}

function warnSoftLimit(text: string): void {
  const warning = definitionSoftLimitWarning(text);
  if (warning) process.stderr.write(`${warning}\n`);
}

function resolveDir(arg: string): string {
  const paths = resolvePaths();
  return resolveIdentityDir(arg, paths.identitiesDir);
}

function cmdShow(argv: string[]): number {
  const { positionals, options } = parseArgs(argv, []);
  assertKnownOptions(options, ["json"]);
  if (positionals.length !== 1) {
    throw new AgentIdentityError("INVALID_ARGS", `Usage: agent-id define show <id|path> [--json]\n${USAGE}`);
  }
  const dir = resolveDir(positionals[0]!);
  const cfg = loadIdentity(dir);
  const info = describeDefinition(dir, cfg);
  warnSoftLimit(info.definition);
  if (options["json"] === true) {
    process.stdout.write(JSON.stringify(info, null, 2) + "\n");
  } else {
    // Plain text: empty definition prints an empty line (and exits 0).
    process.stdout.write(info.definition + "\n");
  }
  return 0;
}

async function cmdSet(argv: string[]): Promise<number> {
  const { positionals, options } = parseArgs(argv, [
    "author",
    "expect-version",
    "reason",
    "text",
    "file",
  ]);
  assertKnownOptions(options, [
    "author",
    "expect-version",
    "reason",
    "text",
    "file",
    "stdin",
    "json",
  ]);
  if (positionals.length !== 1) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `Usage: agent-id define set <id|path> --author user|agent --expect-version <n> [--reason <text>] (--text <text> | --file <path> | --stdin)\n${USAGE}`
    );
  }
  const dir = resolveDir(positionals[0]!);
  const author = parseAuthor(options);
  const expectVersion = parseExpectVersion(options);
  const text = readDefinitionSource(options);
  const reason = opt(options, "reason");
  const record = await setDefinition(dir, {
    author,
    expectVersion,
    text,
    ...(reason !== undefined ? { reason } : {}),
  });
  warnSoftLimit(record.text);
  const cfg = loadIdentity(dir);
  if (options["json"] === true) {
    process.stdout.write(
      JSON.stringify(
        {
          identity_id: cfg.id,
          version: record.version,
          at: record.at,
          author: record.author,
          reason: record.reason ?? "",
          definition: record.text,
        },
        null,
        2
      ) + "\n"
    );
  } else {
    process.stdout.write(
      `definition updated: ${cfg.id} version ${record.version} (author=${record.author})\n`
    );
  }
  return 0;
}

function cmdHistory(argv: string[]): number {
  const { positionals, options } = parseArgs(argv, []);
  assertKnownOptions(options, ["json"]);
  if (positionals.length !== 1) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `Usage: agent-id define history <id|path> [--json]\n${USAGE}`
    );
  }
  const dir = resolveDir(positionals[0]!);
  loadIdentity(dir);
  const history = loadDefinitionHistory(dir);
  // Ascending version order; `reason` is always present (empty string when none).
  const json = history.map((r) => ({
    version: r.version,
    at: r.at,
    author: r.author,
    reason: r.reason ?? "",
    text: r.text,
  }));
  for (const r of history) warnSoftLimit(r.text);
  if (options["json"] === true) {
    process.stdout.write(JSON.stringify(json, null, 2) + "\n");
    return 0;
  }
  if (history.length === 0) {
    process.stdout.write("(no definition history)\n");
    return 0;
  }
  for (const r of history) {
    const meta = [`v${r.version}`, r.at, `author=${r.author}`];
    if (r.reason !== undefined) meta.push(`reason=${r.reason}`);
    process.stdout.write(meta.join("  ") + "\n");
    if (r.text === "") {
      process.stdout.write("    (empty)\n");
    } else {
      const total = codePointLength(r.text);
      const preview = truncateCodePoints(r.text, HISTORY_PREVIEW_CHARS);
      const lines = preview.split("\n");
      for (const line of lines) process.stdout.write(`    ${line}\n`);
      if (preview !== r.text) {
        process.stdout.write(
          `    … (preview truncated: ${HISTORY_PREVIEW_CHARS}/${total} code points; use --json for full text)\n`
        );
      }
    }
  }
  return 0;
}

async function cmdRevert(argv: string[]): Promise<number> {
  const { positionals, options } = parseArgs(argv, [
    "author",
    "expect-version",
    "reason",
  ]);
  assertKnownOptions(options, ["author", "expect-version", "reason", "json"]);
  if (positionals.length !== 2) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `Usage: agent-id define revert <id|path> <version> --author user|agent --expect-version <n> [--reason <text>]\n${USAGE}`
    );
  }
  const dir = resolveDir(positionals[0]!);
  const rawVersion = positionals[1]!;
  if (!/^\d+$/.test(rawVersion)) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `Target version must be a non-negative integer, got ${JSON.stringify(rawVersion)}`
    );
  }
  const targetVersion = Number(rawVersion);
  if (!Number.isSafeInteger(targetVersion)) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `Target version is out of range: ${rawVersion}`
    );
  }
  const author = parseAuthor(options);
  const expectVersion = parseExpectVersion(options);
  const reason = opt(options, "reason");
  const record: DefinitionVersion = await revertDefinition(dir, targetVersion, {
    author,
    expectVersion,
    ...(reason !== undefined ? { reason } : {}),
  });
  warnSoftLimit(record.text);
  const cfg = loadIdentity(dir);
  if (options["json"] === true) {
    process.stdout.write(
      JSON.stringify(
        {
          identity_id: cfg.id,
          version: record.version,
          at: record.at,
          author: record.author,
          reason: record.reason ?? "",
          definition: record.text,
          restored_from: targetVersion,
        },
        null,
        2
      ) + "\n"
    );
  } else {
    process.stdout.write(
      `definition reverted: ${cfg.id} version ${record.version} (author=${record.author}, restored from v${targetVersion})\n`
    );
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
  if (sub === "show") return cmdShow(rest);
  if (sub === "set") return cmdSet(rest);
  if (sub === "history") return cmdHistory(rest);
  if (sub === "revert") return cmdRevert(rest);
  if (sub === "suggest") return cmdSuggest(rest);
  if (sub === "proposals") return cmdProposals(rest);
  if (sub === "proposal") return cmdProposal(rest);
  if (sub === "accept") return cmdAccept(rest);
  if (sub === "reject") return cmdReject(rest);
  throw new AgentIdentityError(
    "INVALID_ARGS",
    `Unknown define subcommand: ${sub}\n${USAGE}`
  );
}
