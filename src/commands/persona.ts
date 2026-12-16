import { resolvePaths } from "../config.js";
import { AgentIdentityError } from "../errors.js";
import { loadIdentity, resolveIdentityDir } from "../identity.js";
import {
  DEFAULT_PERSONA_PACK_SLUG,
  listPersonaPacks,
  loadPersonaPack,
} from "../persona-pack.js";
import { loadWakeConfig, resolveWakeSettings } from "../wake.js";
import { opt, parseArgs } from "../util/args.js";

const USAGE = `Usage:
  agent-id persona list <id|path> [--json]
  agent-id persona preview <id|path> [--pack <slug>] [--json]

Notes:
  Packs live in identityDir/persona-packs/<slug>/ (pack.json schema 1 + .md blocks).
  "default" is the legacy persona (persona/*.md or identity.persona) and cannot be shadowed.
  preview prints the assembled persona text plus chars / max_chars / over_budget and block sources.
  chars counts Unicode code points; max_chars comes from wake.json (events.session_start.max_chars,
  else defaults.max_chars, else the built-in default). Preview is read-only: no state is written.
  --pack defaults to "default".`;

function assertKnownOptions(
  options: Record<string, string | true>,
  allowed: string[]
): void {
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key)) {
      throw new AgentIdentityError(
        "INVALID_ARGS",
        `Unknown option: --${key}\n${USAGE}`
      );
    }
  }
}

function resolveIdentity(arg: string, options: Record<string, string | true>) {
  const paths = resolvePaths({ identitiesDir: opt(options, "identities-dir") });
  const dir = resolveIdentityDir(arg, paths.identitiesDir);
  const cfg = loadIdentity(dir);
  return { dir, cfg };
}

function cmdList(argv: string[]): number {
  const { positionals, options } = parseArgs(argv, ["identities-dir"]);
  assertKnownOptions(options, ["json", "identities-dir"]);
  if (positionals.length !== 1) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `Usage: agent-id persona list <id|path> [--json]\n${USAGE}`
    );
  }
  const { dir, cfg } = resolveIdentity(positionals[0]!, options);
  const packs = listPersonaPacks(dir, cfg);
  if (options["json"] === true) {
    process.stdout.write(JSON.stringify(packs, null, 2) + "\n");
    return 0;
  }
  for (const p of packs) {
    const parts = [
      `slug=${p.slug}`,
      `name=${p.name}`,
      `blocks=${p.blocks.length}`,
      `default=${p.isDefault ? "yes" : "no"}`,
    ];
    if (p.description !== "") parts.push(`description=${p.description}`);
    process.stdout.write(parts.join("  ") + "\n");
  }
  return 0;
}

function cmdPreview(argv: string[]): number {
  const { positionals, options } = parseArgs(argv, ["pack", "identities-dir"]);
  assertKnownOptions(options, ["json", "pack", "identities-dir"]);
  if (positionals.length !== 1) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `Usage: agent-id persona preview <id|path> [--pack <slug>] [--json]\n${USAGE}`
    );
  }
  const { dir, cfg } = resolveIdentity(positionals[0]!, options);
  const slug = opt(options, "pack") ?? DEFAULT_PERSONA_PACK_SLUG;
  const pack = loadPersonaPack(dir, cfg, slug);

  // Budget basis: wake.json session_start.max_chars, else defaults.max_chars,
  // else the code default — the same resolution runWake uses. Read-only.
  const wakeConfig = loadWakeConfig(dir, cfg);
  const settings = resolveWakeSettings(wakeConfig);
  const maxChars = settings.maxChars;
  const overBudget = pack.chars > maxChars;

  if (options["json"] === true) {
    const out = {
      identity_id: cfg.id,
      pack: {
        slug: pack.slug,
        name: pack.name,
        description: pack.description,
        isDefault: pack.isDefault,
      },
      blocks: pack.blocks,
      text: pack.text,
      chars: pack.chars,
      max_chars: maxChars,
      over_budget: overBudget,
      sources: pack.sources,
      warnings: pack.warnings,
    };
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    return 0;
  }

  process.stdout.write(pack.text + "\n");
  process.stdout.write(`pack: ${pack.slug} (${pack.name})\n`);
  process.stdout.write(
    `chars: ${pack.chars}  max_chars: ${maxChars}  over_budget: ${overBudget ? "yes" : "no"}\n`
  );
  process.stdout.write(
    `sources: ${pack.sources.length === 0 ? "(none)" : pack.sources.join(", ")}\n`
  );
  for (const w of pack.warnings) {
    process.stderr.write(`${w}\n`);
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
  if (sub === "preview") return cmdPreview(rest);
  throw new AgentIdentityError(
    "INVALID_ARGS",
    `Unknown persona subcommand: ${sub}\n${USAGE}`
  );
}
