import { resolvePaths } from "../config.js";
import { AgentIdentityError } from "../errors.js";
import {
  clearPendingChoice,
  getSessionChoiceState,
  listChoiceIdentities,
  listRecentAnchors,
  readPendingChoice,
  parsePending,
  writePendingChoice,
  isInvalidChoiceError,
  isRetryableStateError,
  toChoiceProblem,
} from "../choice.js";
import { opt, parseArgs } from "../util/args.js";

const USAGE = `Usage: agent-id choice <subcommand> [args] [--identities-dir <dir>] [--state-dir <dir>]

  agent-id choice state <session-id> [--workspace <identity-id>]
      Show the resolved selection state for a new session (JSON).
  agent-id choice identities
      List identities available for selection, including invalid ones with a reason.
  agent-id choice anchors [--limit <n>]
      List recent identity-bound sessions usable as --anchor.
  agent-id choice set <session-id> identity <identity-id> [--anchor <old-session-id>]
  agent-id choice set <session-id> none
      Validate and write (or replace) the pending selection for a session that
      has not been locked yet.
  agent-id choice clear <session-id>
      Drop the pending selection (back to the workspace default).`;

export async function run(argv: string[]): Promise<number | void> {
  const { positionals, options } = parseArgs(argv, [
    "workspace",
    "anchor",
    "limit",
    "identities-dir",
    "state-dir",
  ]);
  const [sub, ...rest] = positionals;
  if (!sub) throw new AgentIdentityError("INVALID_ARGS", USAGE);

  const paths = resolvePaths({
    identitiesDir: opt(options, "identities-dir"),
    stateDir: opt(options, "state-dir"),
  });
  const stateDir = paths.stateDir;
  const identitiesDir = paths.identitiesDir;
  const print = (value: unknown): void => {
    process.stdout.write(JSON.stringify(value, null, 2) + "\n");
  };

  switch (sub) {
    case "state": {
      const sessionId = rest[0];
      if (!sessionId) throw new AgentIdentityError("INVALID_ARGS", USAGE);
      const workspaceIdentity = opt(options, "workspace") ?? null;
      const state = getSessionChoiceState({
        stateDir,
        identitiesDir,
        sessionId,
        workspaceIdentity,
      });
      print({ ok: state.status !== "invalid", state });
      return;
    }
    case "identities": {
      if (rest.length > 0) throw new AgentIdentityError("INVALID_ARGS", USAGE);
      print(listChoiceIdentities({ identitiesDir }));
      return;
    }
    case "anchors": {
      const rawLimit = opt(options, "limit");
      let limit: number | undefined;
      if (rawLimit !== undefined) {
        limit = Number(rawLimit);
        if (!Number.isInteger(limit) || limit < 1) {
          throw new AgentIdentityError("INVALID_ARGS", "--limit must be a positive integer.");
        }
      }
      print(listRecentAnchors({ stateDir, identitiesDir, ...(limit !== undefined ? { limit } : {}) }));
      return;
    }
    case "set": {
      const sessionId = rest[0];
      const mode = rest[1];
      if (!sessionId || (mode !== "identity" && mode !== "none")) {
        throw new AgentIdentityError("INVALID_ARGS", USAGE);
      }
      const anchorId = opt(options, "anchor") ?? null;
      const choice =
        mode === "none"
          ? ({ mode: "none" } as const)
          : ({ mode: "identity", identityId: rest[2] ?? "", ...(anchorId !== null ? { anchorId } : {}) } as const);
      if (mode === "identity" && !rest[2] && anchorId === null) {
        throw new AgentIdentityError("INVALID_ARGS", USAGE);
      }
      if (rest.length > (mode === "identity" ? 3 : 2)) {
        throw new AgentIdentityError("INVALID_ARGS", USAGE);
      }
      try {
        const { pending, validated } = writePendingChoice({
          stateDir,
          identitiesDir,
          sessionId,
          choice,
        });
        print({
          ok: true,
          pending,
          validated:
            validated.mode === "none"
              ? { mode: "none" }
              : {
                  mode: "identity",
                  identityId: validated.identityId,
                  identityUid: validated.identityUid,
                  identityDir: validated.identityDir,
                  anchorId: validated.anchorId,
                },
        });
        return;
      } catch (error) {
        if (isInvalidChoiceError(error) || isRetryableStateError(error)) {
          print({ ok: false, error: toChoiceProblem(error) });
          return 1;
        }
        throw error;
      }
    }
    case "clear": {
      const sessionId = rest[0];
      if (!sessionId || rest.length > 1) throw new AgentIdentityError("INVALID_ARGS", USAGE);
      clearPendingChoice(stateDir, sessionId);
      print({ ok: true, cleared: sessionId });
      return;
    }
    case "pending": {
      const sessionId = rest[0];
      if (!sessionId || rest.length > 1) throw new AgentIdentityError("INVALID_ARGS", USAGE);
      try {
        const pending = readPendingChoice(stateDir, sessionId);
        print({ ok: true, pending });
      } catch (error) {
        if (isInvalidChoiceError(error) || isRetryableStateError(error)) {
          print({ ok: false, error: toChoiceProblem(error) });
          return 1;
        }
        throw error;
      }
      return;
    }
    default:
      throw new AgentIdentityError("INVALID_ARGS", USAGE);
  }
}

// Keep the parser import used if the subcommands above are trimmed later.
void parsePending;
