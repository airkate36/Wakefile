#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { AgentIdentityError, isAgentIdentityError } from "./errors.js";
import { VERSION } from "./version.js";
import { detectDualHome } from "./config.js";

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
  "identity",
  "soul"
] as const;

type CommandModule = {
  run?: (argv: string[]) => Promise<number | void> | number | void;
  default?: (argv: string[]) => Promise<number | void> | number | void;
};

function printUsage(): void {
  console.log(`wakefile — file-first identity layer for AI agents

Usage:
  wakefile init <id> [--dir <path>] [--definition <text> | --definition-file <path>]
  wakefile list                      list identities in the identities directory
  wakefile show <id|path>
  wakefile define show <id|path> [--json]
  wakefile define set <id|path> --author user|agent --expect-version <n> [--reason <text>] (--text <text> | --file <path> | --stdin) [--json]
  wakefile define history <id|path> [--json]
  wakefile define revert <id|path> <version> --author user|agent --expect-version <n> [--reason <text>] [--json]
      identity definition (inline identity.json field; history in definition-history.jsonl; version 0 = empty)
  wakefile define suggest <id|path> --author user|agent (--text <text> | --file <path> | --stdin) (--evidence <json> | --evidence-file <path>) [--reason <text>] [--session <sid>] [--json]
      draft a definition proposal (validated + evidence checked; identity.json and history untouched)
  wakefile define proposals <id|path> [--all] [--json]
  wakefile define proposal <id|path> <pid> [--json]
  wakefile define accept <id|path> <pid> [--note <text>] [--json]
  wakefile define reject <id|path> <pid> [--note <text>] [--json]
      review proposals; accept (the ONLY write point) applies via setDefinition; reject only records the decision
  wakefile candidates list <id|path> [--kind memory|soul] [--all] [--json]
  wakefile candidates show <id|path> <cid> [--json]
  wakefile candidates accept <id|path> <cid> [--note <text>] [--json]
  wakefile candidates reject <id|path> <cid> [--note <text>] [--json]
  wakefile candidates ingest <id|path> (--items <json> | --items-file <path>) (--transcript <text> | --transcript-file <path>) [--session <sid>] [--origin distill|manual] [--kind memory|soul] [--window <from>-<to>] [--max-items <n>] [--json]
      candidate inbox (identityDir/candidates.jsonl): distilled memories / soul traits with transcript-verified quotes; accept is the ONLY write point
  wakefile wake <id|path> [--session <sid>] [--anchor <old-session-id>] [--dry-run] [--json] [--strict] [--expect-digest <hex>] [--persona-pack <slug>] [--query <text>]
  wakefile wake --anchor <old-session-id> [--session <sid>] [--dry-run] [--json]
  wakefile recall <id|path> [--session <sid>] [--anchor <sid>] "query"
  wakefile remember <id|path> [--session <sid>] [--identities-dir <dir>] [--state-dir <dir>] [--keywords <k1,k2,...>] [--importance <0.05..1.0>] "text"
  wakefile choice <state|identities|anchors|set|clear|pending|pack> ...   (new-session identity selection; pack switches a locked session's persona)
  wakefile persona list <id|path> [--json]          list persona packs (default + persona-packs/<slug>)
  wakefile persona preview <id|path> [--pack <slug>] [--json]
      preview an assembled persona pack with chars / max_chars / sources (read-only)
  wakefile identity delete <slug> [--dry-run] [--yes] [--force] [--detach-sessions] [--identities-dir <dir>] [--state-dir <dir>] [--json]
  wakefile identity restore <backupDir|backupId> [--identities-dir <dir>] [--state-dir <dir>] [--json]
  wakefile identity rebind <backupId> --session <sessionId> [--identities-dir <dir>] [--state-dir <dir>] [--json]
      delete an identity (preview by default; --yes to delete; --force detaches pending only; --detach-sessions explicitly detaches locked sessions after backup) / restore a backup / rebind one session lock from a backup
  wakefile trust <id> [provider]
  wakefile export <id> [--out <dir>]
  wakefile import <dir> [--as <id>] [--keep-uid]
      export --out is the parent directory (writes to <dir>/<id>-identity/);
      import accepts the package directory or its parent (auto-finds the single <id>-identity/);
      import refuses when the uid is already used by another slug (IDENTITY_UID_CONFLICT);
      --keep-uid allows a deliberate clone sharing that uid (same session locks / memory namespace)
  wakefile soul show <id|path> [--json]
  wakefile soul history <id|path> [--json]
  wakefile soul revert <id|path> <version> --expect-version <n> [--reason <text>] [--json]
  wakefile soul migrate <id|path> [--dry-run] [--json]
      versioned soul store (identityDir/soul/active.json + history.jsonl); version 0 = empty; revert 0 clears;
      history is append-only; migrate turns legacy soul/*.md into version 1 (first line must be
      "<!-- candidate <id> | accepted at <ISO> | evidence: N quotes (transcript) -->"; aborts without
      writing when every file is unparseable)

Global:
  --help      show this help
  --version   show version

Environment:
  WAKEFILE_HOME       override the identities root (default: ~/.wakefile)
  AGENT_IDENTITY_HOME legacy alias for WAKEFILE_HOME (still honored)`);
}

function maybePrintDualHomeNotice(): void {
  const notice = detectDualHome();
  if (!notice) return;
  console.error(
    `wakefile: ~/.wakefile and ~/.agent-identity both hold identities ` +
      `(${notice.legacyCount} in ${notice.legacyHome}); using ${notice.newHome}. ` +
      `To list the legacy identities, set WAKEFILE_HOME=${notice.legacyHome} and run "wakefile list".`
  );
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

  maybePrintDualHomeNotice();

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
