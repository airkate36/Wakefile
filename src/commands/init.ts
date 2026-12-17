import path from "node:path";
import fs from "node:fs";
import { resolvePaths } from "../config.js";
import { AgentIdentityError } from "../errors.js";
import { isValidSlug } from "../identity.js";
import {
  definitionSoftLimitWarning,
  effectiveDefinition,
  initialDefinitionRecord,
  writeInitialDefinitionHistory,
} from "../definition.js";
import { pathExists, writeTextFile } from "../util/fs.js";
import { parseArgs, opt } from "../util/args.js";
import { uuidv7 } from "../util/uuid.js";

export async function run(argv: string[]): Promise<number | void> {
  const { positionals, options } = parseArgs(argv, [
    "dir",
    "definition",
    "definition-file",
  ]);
  for (const key of Object.keys(options)) {
    if (!["dir", "definition", "definition-file"].includes(key)) {
      throw new AgentIdentityError("INVALID_ARGS", `Unknown option: --${key}`);
    }
  }
  if (positionals.length !== 1) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      "Usage: wakefile init <id> [--dir <path>] [--definition <text> | --definition-file <path>]"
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
  const hasDefinition = options["definition"] !== undefined;
  const hasDefinitionFile = options["definition-file"] !== undefined;
  if (hasDefinition && hasDefinitionFile) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      "Use only one of --definition <text> or --definition-file <path>."
    );
  }
  let definitionText = "";
  if (hasDefinition) {
    definitionText = opt(options, "definition") as string;
  } else if (hasDefinitionFile) {
    const file = opt(options, "definition-file") as string;
    try {
      definitionText = fs.readFileSync(file, "utf8");
    } catch (err) {
      throw new AgentIdentityError(
        "INVALID_ARGS",
        `Cannot read definition file ${file}: ${(err as Error).message}`
      );
    }
  }
  definitionText = effectiveDefinition(definitionText);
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

  const initialRecord =
    definitionText === "" ? null : initialDefinitionRecord(definitionText, created_at);
  const identityJson =
    JSON.stringify(
      {
        schema: 1,
        uid,
        id,
        name: id,
        ...(definitionText !== "" ? { definition: definitionText } : {}),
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
  if (initialRecord) {
    writeInitialDefinitionHistory(identityDir, initialRecord);
    const warning = definitionSoftLimitWarning(definitionText);
    if (warning) console.error(warning);
  }

  console.log(`Initialized identity "${id}" at ${identityDir}`);
}
