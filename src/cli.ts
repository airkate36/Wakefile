#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { AgentIdentityError, isAgentIdentityError } from "./errors.js";
import { VERSION } from "./version.js";

const COMMANDS = [
  "init",
  "list",
  "show",
  "define",
  "candidates",
  "candidate",
  "wake",
  "recall",
  "remember",
  "trust",
  "export",
  "import",
  "choice",
  "persona",
  "identity"
] as const;

type CommandModule = {
  run?: (argv: string[]) => Promise<number | void> | number | void;
  default?: (argv: string[]) => Promise<number | void> | number | void;
};

function printUsage(): void {
  console.log(`agent-id — file-first identity layer for AI agents

Usage:
  agent-id init <id> [--dir <path>] [--definition <text> | --definition-file <path>]
  agent-id list                      list identities in the identities directory
  agent-id show <id|path>
  agent-id define show <id|path> [--json]
  agent-id define set <id|path> --author user|agent --expect-version <n> [--reason <text>] (--text <text> | --file <path> | --stdin) [--json]
  agent-id define history <id|path> [--json]
  agent-id define revert <id|path> <version> --author user|agent --expect-version <n> [--reason <text>] [--json]
      identity definition (inline identity.json field; history in definition-history.jsonl; version 0 = empty)
  agent-id define suggest <id|path> --author user|agent (--text <text> | --file <path> | --stdin) (--evidence <json> | --evidence-file <path>) [--reason <text>] [--session <sid>] [--json]
      draft a definition proposal (validated + evidence checked; identity.json and history untouched)
  agent-id define proposals <id|path> [--all] [--json]
  agent-id define proposal <id|path> <pid> [--json]
  agent-id define accept <id|path> <pid> [--note <text>] [--json]
  agent-id define reject <id|path> <pid> [--note <text>] [--json]
      review proposals; accept (the ONLY write point) applies via setDefinition; reject only records the decision
  agent-id candidates list <id|path> [--kind memory|soul] [--all] [--json]
  agent-id candidates show <id|path> <cid> [--json]
  agent-id candidates accept <id|path> <cid> [--note <text>] [--json]
  agent-id candidates reject <id|path> <cid> [--note <text>] [--json]
  agent-id candidates ingest <id|path> (--items <json> | --items-file <path>) (--transcript <text> | --transcript-file <path>) [--session <sid>] [--origin distill|manual] [--kind memory|soul] [--window <from>-<to>] [--max-items <n>] [--json]
      candidate inbox (identityDir/candidates.jsonl): distilled memories / soul traits with transcript-verified quotes; accept is the ONLY write point
  agent-id wake <id|path> [--session <sid>] [--anchor <old-session-id>] [--dry-run] [--json] [--strict] [--expect-digest <hex>] [--persona-pack <slug>]
  agent-id wake --anchor <old-session-id> [--session <sid>] [--dry-run] [--json]
  agent-id recall <id|path> [--session <sid>] [--anchor <sid>] "query"
  agent-id remember <id|path> [--session <sid>] [--identities-dir <dir>] [--state-dir <dir>] "text"
  agent-id choice <state|identities|anchors|set|clear|pending|pack> ...   (new-session identity selection; pack switches a locked session's persona)
  agent-id persona list <id|path> [--json]          list persona packs (default + persona-packs/<slug>)
  agent-id persona preview <id|path> [--pack <slug>] [--json]
      preview an assembled persona pack with chars / max_chars / sources (read-only)
  agent-id identity delete <slug> [--dry-run] [--yes] [--force] [--detach-sessions] [--identities-dir <dir>] [--state-dir <dir>] [--json]
  agent-id identity restore <backupDir|backupId> [--identities-dir <dir>] [--state-dir <dir>] [--json]
  agent-id identity rebind <backupId> --session <sessionId> [--identities-dir <dir>] [--state-dir <dir>] [--json]
      delete an identity (preview by default; --yes to delete; --force detaches pending only; --detach-sessions explicitly detaches locked sessions after backup) / restore a backup / rebind one session lock from a backup
  agent-id trust <id> [provider]
  agent-id export <id> [--out <dir>]
  agent-id import <dir> [--as <id>] [--keep-uid]
      import refuses when the uid is already used by another slug (IDENTITY_UID_CONFLICT);
      --keep-uid allows a deliberate clone sharing that uid (same session locks / memory namespace)

Global:
  --help      show this help
  --version   show version

Environment:
  AGENT_IDENTITY_HOME  override the identities root (default: ~/.agent-identity)`);
}

export async function runCli(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;

  if (!command || command === "--help" || command === "-h") {
    printUsage();
    return 0;
  }
  if (command === "--version" || command === "-v") {
    console.log(VERSION);
    return 0;
  }
  if (!(COMMANDS as readonly string[]).includes(command)) {
    console.error(`Unknown command: ${command}\n`);
    printUsage();
    return 1;
  }

  try {
    const moduleUrl = new URL(`./commands/${command}.js`, import.meta.url);
    const mod = (await import(moduleUrl.href)) as CommandModule;
    const run = mod.run ?? mod.default;
    if (typeof run !== "function") {
      throw new AgentIdentityError(
        "NOT_IMPLEMENTED",
        `Command "${command}" does not export a run(argv) function.`
      );
    }
    const code = await run(rest);
    return typeof code === "number" ? code : 0;
  } catch (error) {
    if (isAgentIdentityError(error)) {
      console.error(`${error.code}: ${error.message}`);
    } else if (error instanceof Error) {
      console.error(error.message);
    } else {
      console.error(String(error));
    }
    return 1;
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
