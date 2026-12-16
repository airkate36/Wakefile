import { resolvePaths } from "../config.js";
import { AgentIdentityError } from "../errors.js";
import { loadIdentity, resolveIdentityDir } from "../identity.js";
import { readSessionLock } from "../session.js";
import { rememberWithProvider } from "../provider/index.js";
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
      'Usage: agent-id remember <id|path> [--session <sid>] [--identities-dir <dir>] [--state-dir <dir>] "text"'
    );
  }

  const text = positionals[1]!;
  if (text.trim().length === 0) {
    throw new AgentIdentityError("INVALID_ARGS", "Memory text must not be empty.");
  }

  const paths = resolvePaths({
    identitiesDir: opt(options, "identities-dir"),
    stateDir: opt(options, "state-dir"),
  });
  const identityDir = resolveIdentityDir(positionals[0]!, paths.identitiesDir);
  const cfg = loadIdentity(identityDir);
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

  const out = await rememberWithProvider({
    identityDir,
    uid: cfg.uid,
    text,
    ...(sessionId !== undefined ? { sessionId } : {}),
  });

  const idPart = out.id !== undefined ? `, id: ${out.id}` : "";
  process.stdout.write(`Remembered via provider ${out.providerName}${idPart}\n`);
  for (const warning of out.warnings ?? []) {
    process.stderr.write(`${warning}\n`);
  }
}
