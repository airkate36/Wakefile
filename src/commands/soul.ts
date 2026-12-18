/**
 * `wakefile soul` — CLI over the versioned soul store (src/soul.ts).
 *
 * read-only `show` / `history`, plus `revert` and `migrate` (the write points).
 * `migrate` turns legacy `soul/*.md` evidence into version 1 of the store, or
 * appends only the missing legacy entries as the next version when one exists.
 */
import { resolvePaths } from "../config.js";
import { AgentIdentityError } from "../errors.js";
import { loadIdentity, resolveIdentityDir } from "../identity.js";
import {
  LEGACY_SOUL_HEADER_FORMAT,
  loadSoulState,
  migrateLegacySoul,
  readSoulHistory,
  revertSoulVersion,
  type SoulState,
} from "../soul.js";
import { parseArgs, opt } from "../util/args.js";

const USAGE = `Usage:
  wakefile soul show <id|path> [--json]
  wakefile soul history <id|path> [--json]
  wakefile soul revert <id|path> <version> --expect-version <n> [--reason <text>] [--json]
  wakefile soul migrate <id|path> [--dry-run] [--json]

Notes:
  soul is the versioned, user-accepted behavioural principle store under identityDir/soul/ (active.json + history.jsonl).
  version 0 means "empty"; revert 0 clears the soul. history is append-only and never rewritten.
  --expect-version is mandatory for revert: pass the current version; a conflict fails with SOUL_VERSION_CONFLICT and writes nothing.
  migrate turns legacy soul/*.md files into versioned soul (active.json + history.jsonl): version 1 when empty, otherwise appends only missing entries as the next version. Legacy .md files are left in place.
  legacy soul/*.md first line must be: ${LEGACY_SOUL_HEADER_FORMAT} (body follows on the next line; when every file is unparseable, migrate aborts without writing).
  show/history are read-only; revert and migrate are the write points.`;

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
    throw new AgentIdentityError("INVALID_ARGS", `--expect-version is out of range: ${raw}`);
  }
  return n;
}

function parseTargetVersion(raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `Target version must be a non-negative integer, got ${JSON.stringify(raw)}`
    );
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) {
    throw new AgentIdentityError("INVALID_ARGS", `Target version is out of range: ${raw}`);
  }
  return n;
}

function printEntry(id: string, text: string): void {
  process.stdout.write(`  - ${id}\n`);
  for (const line of text.split("\n")) process.stdout.write(`      ${line}\n`);
}

function cmdShow(argv: string[]): number {
  const { positionals, options } = parseArgs(argv, []);
  assertKnownOptions(options, ["json"]);
  if (positionals.length !== 1) {
    throw new AgentIdentityError("INVALID_ARGS", `Usage: wakefile soul show <id|path> [--json]\n${USAGE}`);
  }
  const dir = resolveDir(positionals[0]!);
  const cfg = loadIdentity(dir);
  const state = loadSoulState(dir);
  if (options["json"] === true) {
    process.stdout.write(
      JSON.stringify(
        {
          identity_id: cfg.id,
          version: state?.version ?? 0,
          at: state?.at ?? "",
          entries: state?.entries ?? [],
        },
        null,
        2
      ) + "\n"
    );
    return 0;
  }
  if (state === null) {
    process.stdout.write("(no soul) v0\n");
    return 0;
  }
  process.stdout.write(
    `soul v${state.version} at ${state.at} (${state.entries.length} entries)\n`
  );
  for (const e of state.entries) printEntry(e.id, e.text);
  return 0;
}

function cmdHistory(argv: string[]): number {
  const { positionals, options } = parseArgs(argv, []);
  assertKnownOptions(options, ["json"]);
  if (positionals.length !== 1) {
    throw new AgentIdentityError("INVALID_ARGS", `Usage: wakefile soul history <id|path> [--json]\n${USAGE}`);
  }
  const dir = resolveDir(positionals[0]!);
  const cfg = loadIdentity(dir);
  const history = readSoulHistory(dir);
  if (options["json"] === true) {
    process.stdout.write(
      JSON.stringify({ identity_id: cfg.id, history }, null, 2) + "\n"
    );
    return 0;
  }
  if (history.length === 0) {
    process.stdout.write("(no soul history)\n");
    return 0;
  }
  for (const r of history) {
    const meta = [`v${r.version}`, r.at, r.action, `author=${r.author}`];
    if (r.reason !== undefined) meta.push(`reason=${r.reason}`);
    if (r.reverted_from !== undefined) meta.push(`reverted_from=${r.reverted_from}`);
    process.stdout.write(meta.join("  ") + "\n");
    for (const e of r.entries) printEntry(e.id, e.text);
  }
  return 0;
}

async function cmdRevert(argv: string[]): Promise<number> {
  const { positionals, options } = parseArgs(argv, ["expect-version", "reason"]);
  assertKnownOptions(options, ["expect-version", "reason", "json"]);
  if (positionals.length !== 2) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `Usage: wakefile soul revert <id|path> <version> --expect-version <n> [--reason <text>] [--json]\n${USAGE}`
    );
  }
  const dir = resolveDir(positionals[0]!);
  const targetVersion = parseTargetVersion(positionals[1]!);
  const expectVersion = parseExpectVersion(options);
  const reason = opt(options, "reason");
  const state: SoulState = await revertSoulVersion(dir, targetVersion, {
    expectVersion,
    ...(reason !== undefined ? { reason } : {}),
  });
  const cfg = loadIdentity(dir);
  if (options["json"] === true) {
    process.stdout.write(
      JSON.stringify(
        {
          identity_id: cfg.id,
          version: state.version,
          at: state.at,
          entries: state.entries,
          restored_from: targetVersion,
        },
        null,
        2
      ) + "\n"
    );
  } else {
    process.stdout.write(
      `soul reverted: ${cfg.id} version ${state.version} (restored from v${targetVersion})\n`
    );
  }
  return 0;
}

async function cmdMigrate(argv: string[]): Promise<number> {
  const { positionals, options } = parseArgs(argv, []);
  assertKnownOptions(options, ["dry-run", "json"]);
  if (positionals.length !== 1) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `Usage: wakefile soul migrate <id|path> [--dry-run] [--json]\n${USAGE}`
    );
  }
  const dir = resolveDir(positionals[0]!);
  const cfg = loadIdentity(dir);
  const result = await migrateLegacySoul(dir, {
    dryRun: options["dry-run"] === true,
  });
  if (options["json"] === true) {
    process.stdout.write(
      JSON.stringify(
        {
          identity_id: cfg.id,
          dry_run: result.dryRun,
          version: result.state?.version ?? 0,
          migrated: result.entries.length,
          unchanged: result.unchanged === true,
          skipped: result.skipped,
          entries: result.entries,
          warnings: result.warnings,
        },
        null,
        2
      ) + "\n"
    );
    return 0;
  }
  if (result.dryRun) {
    process.stdout.write(
      `dry-run: 将迁移 ${result.entries.length} 条 soul（跳过 ${result.skipped} 个坏文件）\n`
    );
  } else {
    process.stdout.write(
      result.unchanged === true
        ? `soul migrate: ${cfg.id} already up to date (v${result.state!.version})\n`
        : `soul migrated: ${cfg.id} version ${result.state!.version} (${result.entries.length} entries, ${result.skipped} skipped)\n`
    );
  }
  for (const w of result.warnings) process.stdout.write(`  warning: ${w}\n`);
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
  if (sub === "history") return cmdHistory(rest);
  if (sub === "revert") return cmdRevert(rest);
  if (sub === "migrate") return cmdMigrate(rest);
  throw new AgentIdentityError("INVALID_ARGS", `Unknown soul subcommand: ${sub}\n${USAGE}`);
}
