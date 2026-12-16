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
import { loadIdentity, resolveIdentityDir } from "../identity.js";
import { codePointLength, truncateCodePoints } from "../util/text.js";
import { parseArgs, opt } from "../util/args.js";

const HISTORY_PREVIEW_CHARS = 200;

const USAGE = `Usage:
  agent-id define show <id|path> [--json]
  agent-id define set <id|path> --author user|agent --expect-version <n> [--reason <text>] (--text <text> | --file <path> | --stdin) [--json]
  agent-id define history <id|path> [--json]
  agent-id define revert <id|path> <version> --author user|agent --expect-version <n> [--reason <text>] [--json]

Notes:
  definition is stored inline in identity.json (max ${DEFINITION_SOFT_LIMIT} Unicode code points is a soft cap: longer text is kept and warned).
  history is identityDir/definition-history.jsonl; version 0 means "empty".
  --expect-version is mandatory: pass the current version (0 before the first write); conflicts fail with DEFINITION_VERSION_CONFLICT and write nothing.
  --file - reads the file contents from stdin; --text keeps the value exactly as given.`;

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

function cmdSet(argv: string[]): number {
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
  const record = setDefinition(dir, {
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

function cmdRevert(argv: string[]): number {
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
  const record: DefinitionVersion = revertDefinition(dir, targetVersion, {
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
  throw new AgentIdentityError(
    "INVALID_ARGS",
    `Unknown define subcommand: ${sub}\n${USAGE}`
  );
}
