/**
 * `wakefile candidate <id|path> <cid>` — short alias for
 * `wakefile candidates show`. Kept as its own command module because cli.ts
 * routes `wakefile <command>` to `./commands/<command>.js`.
 */
import { run as runCandidates } from "./candidates.js";

export async function run(argv: string[]): Promise<number | void> {
  return runCandidates(["show", ...argv]);
}
