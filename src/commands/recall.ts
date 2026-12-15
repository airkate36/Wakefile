import { resolvePaths } from "../config.js";
import { AgentIdentityError } from "../errors.js";
import { loadIdentity, resolveIdentityDir } from "../identity.js";
import { readSessionLock } from "../session.js";
import { recallForWake } from "../provider/index.js";
import { PROVIDER_DEFAULT_LIMIT } from "../wake.js";
import { parseArgs, opt } from "../util/args.js";

export async function run(argv: string[]): Promise<number | void> {
  const { positionals, options } = parseArgs(argv, [
    "session",
    "identities-dir",
    "state-dir",
  ]);
  if (positionals.length !== 2) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      'Usage: agent-id recall <id|path> [--session <sid>] "query"'
    );
  }

  const paths = resolvePaths({
    identitiesDir: opt(options, "identities-dir"),
    stateDir: opt(options, "state-dir"),
  });
  const identityDir = resolveIdentityDir(positionals[0]!, paths.identitiesDir);
  const cfg = loadIdentity(identityDir);
  const query = positionals[1]!;
  const sessionId = opt(options, "session");

  if (sessionId !== undefined) {
    const lock = readSessionLock(paths.stateDir, sessionId);
    if (lock && lock.identity_uid !== cfg.uid) {
      throw new AgentIdentityError(
        "SESSION_IDENTITY_LOCKED",
        `Session is bound to another identity (uid ${lock.identity_uid}).`
      );
    }
  }

  const out = await recallForWake({
    identityDir,
    uid: cfg.uid,
    query,
    limit: PROVIDER_DEFAULT_LIMIT,
    sessionId,
  });

  if (out.text !== "") {
    process.stdout.write(out.text + "\n");
  } else {
    // No provider (or empty recall): hint, not an error.
    process.stdout.write("未配置 provider\n");
  }
  for (const w of out.warnings) {
    process.stderr.write(`${w}\n`);
  }
}
