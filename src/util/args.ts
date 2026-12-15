import { AgentIdentityError } from "../errors.js";

export interface ParsedArgs {
  positionals: string[];
  options: Record<string, string | true>;
}

/**
 * Split argv into positionals and `--flag` options. Flags listed in
 * `valueFlags` consume the following token as their value; all others are
 * boolean. Short `-x` flags are rejected.
 */
export function parseArgs(argv: string[], valueFlags: string[]): ParsedArgs {
  const positionals: string[] = [];
  const options: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const name = arg.slice(2);
      if (!name) {
        throw new AgentIdentityError("INVALID_ARGS", "Empty flag.");
      }
      if (valueFlags.includes(name)) {
        const val = argv[++i];
        if (val === undefined) {
          throw new AgentIdentityError(
            "INVALID_ARGS",
            `Missing value for --${name}.`
          );
        }
        options[name] = val;
      } else {
        options[name] = true;
      }
    } else if (arg.startsWith("-") && arg.length > 1) {
      throw new AgentIdentityError("INVALID_ARGS", `Unknown flag: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, options };
}

/** Extract a string-valued option, or undefined when absent or boolean. */
export function opt(
  options: Record<string, string | true>,
  key: string
): string | undefined {
  const v = options[key];
  return typeof v === "string" ? v : undefined;
}
