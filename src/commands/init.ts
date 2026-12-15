import path from "node:path";
import { resolvePaths } from "../config.js";
import { AgentIdentityError } from "../errors.js";
import { isValidSlug } from "../identity.js";
import { pathExists, writeTextFile } from "../util/fs.js";
import { parseArgs, opt } from "../util/args.js";
import { uuidv7 } from "../util/uuid.js";

export async function run(argv: string[]): Promise<number | void> {
  const { positionals, options } = parseArgs(argv, ["dir"]);
  if (positionals.length !== 1) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      "Usage: agent-id init <id> [--dir <path>]"
    );
  }
  const id = positionals[0]!;
  if (!isValidSlug(id)) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `Invalid id "${id}": must match [a-z0-9][a-z0-9-]{0,47}.`
    );
  }

  const paths = resolvePaths();
  const dirArg = opt(options, "dir");
  const identityDir = dirArg
    ? path.resolve(dirArg)
    : path.join(paths.identitiesDir, id);

  if (pathExists(path.join(identityDir, "identity.json"))) {
    throw new AgentIdentityError(
      "IDENTITY_ID_CONFLICT",
      `Identity already exists at ${identityDir}`
    );
  }

  const uid = uuidv7();
  const created_at = new Date().toISOString();

  const identityJson =
    JSON.stringify(
      {
        schema: 1,
        uid,
        id,
        name: id,
        created_at,
      },
      null,
      2
    ) + "\n";

  writeTextFile(path.join(identityDir, "identity.json"), identityJson);
  writeTextFile(
    path.join(identityDir, "persona", "00-base.md"),
    `# ${id}\n\nYou are ${id}, a helpful AI assistant.\n`
  );
  writeTextFile(path.join(identityDir, "handoff.md"), "");

  console.log(`Initialized identity "${id}" at ${identityDir}`);
}
