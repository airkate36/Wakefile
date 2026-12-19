import { resolvePaths } from "../config.js";
import { AgentIdentityError } from "../errors.js";
import { loadIdentity, resolveIdentityDir } from "../identity.js";
import { readSessionLock } from "../session.js";
import { rememberWithProvider } from "../provider/index.js";
import { parseArgs, opt } from "../util/args.js";
import { codePointLength } from "../util/text.js";

const USAGE =
  'Usage: wakefile remember <id|path> [--session <sid>] [--identities-dir <dir>] [--state-dir <dir>] [--keywords <k1,k2,...>] [--importance <0.05..1.0>] "text"';

/** Split a comma-separated keyword list (half-width `,` or full-width `，`). */
function parseKeywords(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(/[,，]/)) {
    const keyword = part.trim();
    if (keyword.length === 0) continue;
    if (seen.has(keyword)) continue;
    seen.add(keyword);
    out.push(keyword);
  }
  return out;
}

export async function run(argv: string[]): Promise<number | void> {
  const { positionals, options } = parseArgs(argv, [
    "session",
    "identities-dir",
    "state-dir",
    "keywords",
    "importance",
  ]);
  if (positionals.length !== 2) {
    throw new AgentIdentityError("INVALID_ARGS", USAGE);
  }

  const text = positionals[1]!;
  if (text.trim().length === 0) {
    throw new AgentIdentityError("INVALID_ARGS", "Memory text must not be empty.");
  }

  // v1.5.4: validate write metadata before any provider call (zero write on
  // bad input). The provider then decides whether it can actually store them.
  let keywords: string[] | undefined;
  const keywordsRaw = opt(options, "keywords");
  if (keywordsRaw !== undefined) {
    keywords = parseKeywords(keywordsRaw);
    if (keywords.length < 1 || keywords.length > 8) {
      throw new AgentIdentityError(
        "INVALID_ARGS",
        "--keywords 需要 1–8 个关键词（与 memory 后端上限一致）"
      );
    }
    for (const keyword of keywords) {
      const len = codePointLength(keyword);
      if (len < 1 || len > 20) {
        throw new AgentIdentityError(
          "INVALID_ARGS",
          "--keywords 每个关键词需 1–20 个字符"
        );
      }
    }
  }

  let importance: number | undefined;
  const importanceRaw = opt(options, "importance");
  if (importanceRaw !== undefined) {
    importance = Number(importanceRaw);
    if (!Number.isFinite(importance)) {
      throw new AgentIdentityError(
        "INVALID_ARGS",
        "--importance 必须是有限数字"
      );
    }
    if (importance < 0.05 || importance > 1.0) {
      throw new AgentIdentityError(
        "INVALID_ARGS",
        "--importance 需在 0.05–1.0 之间"
      );
    }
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
    ...(keywords !== undefined ? { keywords } : {}),
    ...(importance !== undefined ? { importance } : {}),
  });

  const idPart = out.id !== undefined ? `, id: ${out.id}` : "";
  process.stdout.write(`Remembered via provider ${out.providerName}${idPart}\n`);
  for (const warning of out.warnings ?? []) {
    process.stderr.write(`${warning}\n`);
  }
}
