import { resolvePaths } from "../config.js";
import { AgentIdentityError } from "../errors.js";
import { loadIdentity, resolveIdentityDir } from "../identity.js";
import { readSessionLock, resolveAnchorChain } from "../session.js";
import { recallForWake } from "../provider/index.js";
import { PROVIDER_DEFAULT_LIMIT } from "../wake.js";
import { parseArgs, opt } from "../util/args.js";

export async function run(argv: string[]): Promise<number | void> {
  const { positionals, options } = parseArgs(argv, [
    "session",
    "anchor",
    "identities-dir",
    "state-dir",
  ]);
  if (positionals.length !== 2) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      'Usage: wakefile recall <id|path> [--session <sid>] [--anchor <sid>] "query"'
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
  const anchorId = opt(options, "anchor");

  if (sessionId !== undefined) {
    const lock = readSessionLock(paths.stateDir, sessionId);
    if (lock && lock.identity_uid !== cfg.uid) {
      throw new AgentIdentityError(
        "SESSION_IDENTITY_LOCKED",
        `Session is bound to another identity (uid ${lock.identity_uid}).`
      );
    }
  }

  let anchorScope: string[] | undefined;
  if (anchorId !== undefined) {
    const anchorLock = readSessionLock(paths.stateDir, anchorId);
    if (anchorLock === null) {
      throw new AgentIdentityError(
        "INVALID_ARGS",
        `Anchor session ${anchorId} has no binding record.`
      );
    }
    if (anchorLock.mode !== "identity") {
      throw new AgentIdentityError(
        "INVALID_ARGS",
        `Anchor session ${anchorId} has no identity binding.`
      );
    }
    if (anchorLock.identity_uid !== cfg.uid) {
      throw new AgentIdentityError(
        "SESSION_IDENTITY_LOCKED",
        `Anchor session ${anchorId} is bound to another identity (uid ${anchorLock.identity_uid}).`
      );
    }
    const chain = resolveAnchorChain(paths.stateDir, anchorId);
    anchorScope =
      sessionId !== undefined
        ? [sessionId, ...chain.filter((id) => id !== sessionId)]
        : chain;
  }

  const out = await recallForWake({
    identityDir,
    uid: cfg.uid,
    query,
    limit: PROVIDER_DEFAULT_LIMIT,
    sessionId,
    ...(anchorScope !== undefined ? { anchorScope } : {}),
  });

  if (out.text !== "") {
    process.stdout.write(out.text + "\n");
  } else if (anchorScope !== undefined) {
    process.stdout.write("No anchor-scoped memory matched.\n");
  } else if (!out.warnings.includes("未配置 provider")) {
    process.stdout.write("No memory matched.\n");
  }
  for (const w of out.warnings) {
    process.stderr.write(`${w}\n`);
  }
  return out.warnings.includes("未配置 provider") ? 1 : 0;
}
