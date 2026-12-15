import { resolvePaths } from "../config.js";
import { AgentIdentityError } from "../errors.js";
import { loadIdentity, resolveIdentityDir } from "../identity.js";
import { loadWakeConfig, runWake } from "../wake.js";
import { recallForWake } from "../provider/index.js";
import { parseArgs, opt } from "../util/args.js";

export async function run(argv: string[]): Promise<number | void> {
  const { positionals, options } = parseArgs(argv, [
    "session",
    "expect-digest",
    "identities-dir",
    "state-dir",
  ]);
  if (positionals.length !== 1) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      "Usage: agent-id wake <id|path> [--session <sid>] [--dry-run] [--json] [--strict] [--expect-digest <hex>]"
    );
  }

  const paths = resolvePaths({
    identitiesDir: opt(options, "identities-dir"),
    stateDir: opt(options, "state-dir"),
  });
  const identityDir = resolveIdentityDir(positionals[0]!, paths.identitiesDir);
  const cfg = loadIdentity(identityDir);
  const wakeConfig = loadWakeConfig(identityDir, cfg);

  const result = await runWake({
    identityDir,
    cfg,
    wakeConfig,
    stateDir: paths.stateDir,
    sessionId: opt(options, "session"),
    expectDigest: opt(options, "expect-digest"),
    dryRun: options["dry-run"] === true,
    strict: options["strict"] === true,
    recallFn: recallForWake,
  });

  if (options["json"] === true) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else {
    process.stdout.write(result.text + "\n");
    for (const w of result.warnings) {
      process.stderr.write(`${w}\n`);
    }
    if (options["dry-run"] === true) {
      process.stderr.write("dry-run: output contains private content\n");
    }
  }
}
