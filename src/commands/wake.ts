import { resolvePaths } from "../config.js";
import { AgentIdentityError } from "../errors.js";
import { loadIdentity, resolveIdentityDir } from "../identity.js";
import { loadWakeConfig, runWake } from "../wake.js";
import { recallForWake } from "../provider/index.js";
import {
  clearPendingChoice,
  normalizePersonaPack,
  readPendingChoice,
  validateChoice,
} from "../choice.js";
import type { IdentityConfig } from "../types.js";
import { parseArgs, opt } from "../util/args.js";

const USAGE =
  "Usage: wakefile wake <id|path> [--session <sid>] [--anchor <old-session-id>] [--dry-run] [--json] [--strict] [--expect-digest <hex>] [--persona-pack <slug>] [--query <text>]";

export async function run(argv: string[]): Promise<number | void> {
  const { positionals, options } = parseArgs(argv, [
    "session",
    "anchor",
    "expect-digest",
    "identities-dir",
    "state-dir",
    "persona-pack",
    "query",
  ]);
  let anchorId = opt(options, "anchor") ?? null;
  if (
    positionals.length !== 1 &&
    !(anchorId !== null && positionals.length === 0)
  ) {
    throw new AgentIdentityError("INVALID_ARGS", USAGE);
  }

  const paths = resolvePaths({
    identitiesDir: opt(options, "identities-dir"),
    stateDir: opt(options, "state-dir"),
  });
  const sessionId = opt(options, "session");
  const dryRun = options["dry-run"] === true;
  const personaPack = opt(options, "persona-pack");
  if (options["persona-pack"] !== undefined && personaPack === undefined) {
    throw new AgentIdentityError("INVALID_ARGS", "--persona-pack requires a value.");
  }
  if (personaPack !== undefined && personaPack.trim() === "") {
    throw new AgentIdentityError("INVALID_ARGS", "--persona-pack requires a non-empty slug.");
  }

  let identityDir: string;
  let cfg: IdentityConfig;
  /** Effective pack: inherited from the anchor lock when the flag is omitted. */
  let effectivePack = personaPack;
  if (anchorId !== null) {
    // P3-alpha: `wake --anchor` continues the identity bound to the old
    // session. The old lock is read-only (never written or touched); an
    // explicit <id|path> alongside --anchor must agree with the anchor's
    // identity or ANCHOR_IDENTITY_CONFLICT is raised. Nothing is written for
    // an invalid anchor.
    if (sessionId === undefined && !dryRun) {
      throw new AgentIdentityError(
        "INVALID_ARGS",
        "wake --anchor requires --session <new-session-id> (or --dry-run)."
      );
    }
    const validated = validateChoice({
      stateDir: paths.stateDir,
      identitiesDir: paths.identitiesDir,
      choice: {
        mode: "identity",
        ...(positionals[0] !== undefined ? { identityId: positionals[0] } : {}),
        anchorId,
        // Omitted => inherit the anchor lock's pack (old locks = default).
        ...(personaPack !== undefined ? { personaPack } : {}),
        source: "explicit",
      },
    });
    if (validated.mode !== "identity") {
      throw new AgentIdentityError("INVALID_ARGS", "Anchor did not resolve to an identity.");
    }
    identityDir = validated.identityDir;
    cfg = validated.cfg;
    effectivePack = validated.personaPack;
  } else {
    identityDir = resolveIdentityDir(positionals[0]!, paths.identitiesDir);
    cfg = loadIdentity(identityDir);
    // P4-D3a: when no pack is given explicitly and the session has a pending
    // identity choice for this identity, the pending record's pack applies
    // (the CLI equivalent of the Host selector). Without a pending record the
    // old behavior stays: `default`. A corrupt pending record is surfaced by
    // readPendingChoice (never silently treated as default).
    if (effectivePack === undefined && sessionId !== undefined) {
      const pending = readPendingChoice(paths.stateDir, sessionId);
      if (pending !== null && pending.mode === "identity" && pending.identity_id === cfg.id) {
        effectivePack = normalizePersonaPack(pending.persona_pack);
        // P4-D3.1 S3: a pending `choice set --anchor` must not lose its
        // continuation chain when `wake --session` is called without --anchor.
        if (anchorId === null && typeof pending.anchor_id === "string" && pending.anchor_id !== "") {
          anchorId = pending.anchor_id;
        }
      }
    }
  }
  const wakeConfig = loadWakeConfig(identityDir, cfg);
  const anchorNote =
    anchorId === null ? undefined : `> Continuation anchor (旧会话接续): ${anchorId}`;

  const result = await runWake({
    identityDir,
    cfg,
    wakeConfig,
    stateDir: paths.stateDir,
    sessionId,
    expectDigest: opt(options, "expect-digest"),
    dryRun,
    strict: options["strict"] === true,
    recallFn: recallForWake,
    ...(effectivePack !== undefined ? { personaPack: effectivePack } : {}),
    ...(anchorNote !== undefined ? { headerNote: anchorNote } : {}),
    lockSource: "explicit" as const,
    ...(anchorId !== null ? { anchorId } : {}),
    // v1.5.4: dynamic provider query (never echoed in --json output; runWake
    // falls back to the seed query when this is absent or normalizes to empty).
    providerQuery: opt(options, "query"),
  });

  // P4-D3.1 S3: a successful CLI wake that locked this session supersedes
  // the pending choice, matching the Host path.
  if (!dryRun && sessionId !== undefined) {
    clearPendingChoice(paths.stateDir, sessionId);
  }

  if (options["json"] === true) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else {
    process.stdout.write(result.text + "\n");
    for (const w of result.warnings) {
      process.stderr.write(`${w}\n`);
    }
    if (options["dry-run"] === true) {
      process.stderr.write(
        "dry-run: preview only; nothing was written. The preview may contain private content.\n"
      );
    }
  }
}
