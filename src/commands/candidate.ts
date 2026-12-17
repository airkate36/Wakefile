/**
 * `agent-id candidate <id|path> <cid>` — short alias for
 * `agent-id candidates show`. Kept as its own command module because cli.ts
 * routes `agent-id <command>` to `./commands/<command>.js`.
 */
import { run as runCandidates } from "./candidates.js";

export async function run(argv: string[]): Promise<number | void> {
  return runCandidates(["show", ...argv]);
}
