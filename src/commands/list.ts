import { resolvePaths } from "../config.js";
import { AgentIdentityError } from "../errors.js";
import { listIdentities } from "../identity.js";
import { parseArgs } from "../util/args.js";

export async function run(argv: string[]): Promise<number | void> {
  const { positionals } = parseArgs(argv, []);
  if (positionals.length !== 0) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      "Usage: wakefile list"
    );
  }
  const paths = resolvePaths();
  for (const slug of listIdentities(paths.identitiesDir)) {
    console.log(slug);
  }
}
