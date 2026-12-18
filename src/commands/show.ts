import path from "node:path";
import { resolvePaths } from "../config.js";
import { AgentIdentityError } from "../errors.js";
import { loadIdentity, resolveIdentityDir } from "../identity.js";
import { loadPersona } from "../persona.js";
import { loadHandoff } from "../handoff.js";
import { loadWakeConfig } from "../wake.js";
import { definitionCodePoints, effectiveDefinition } from "../definition.js";
import { parseArgs } from "../util/args.js";
import { pathExists } from "../util/fs.js";

export async function run(argv: string[]): Promise<number | void> {
  const { positionals } = parseArgs(argv, []);
  if (positionals.length !== 1) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      "Usage: wakefile show <id|path>"
    );
  }
  const paths = resolvePaths();
  const identityDir = resolveIdentityDir(positionals[0]!, paths.identitiesDir);
  const cfg = loadIdentity(identityDir);

  const persona = loadPersona(identityDir, cfg.persona);
  const handoff = loadHandoff(identityDir, cfg);
  const wake = loadWakeConfig(identityDir, cfg);

  console.log(`id: ${cfg.id}`);
  console.log(`name: ${cfg.name}`);
  console.log(`uid: ${cfg.uid}`);
  console.log(
    `description: ${cfg.description && cfg.description !== "" ? cfg.description : "(none)"}`
  );
  if (cfg.persona !== undefined) {
    console.log(`persona (explicit): ${cfg.persona.length === 0 ? "(none)" : cfg.persona.join(", ")}`);
  } else {
    console.log(
      `persona (default persona/*.md): ${persona.sources.length === 0 ? "(none)" : persona.sources.join(", ")}`
    );
  }
  const handoffRel = cfg.handoff ?? "handoff.md";
  const handoffAbs = path.resolve(identityDir, handoffRel);
  const handoffMark =
    handoff.source !== null
      ? ""
      : pathExists(handoffAbs)
        ? " (empty)"
        : " (missing)";
  console.log(`handoff: ${handoff.source ?? handoffRel}${handoffMark}`);
  console.log(`wake: ${cfg.wake ?? "wake.json"}${wake ? "" : " (missing)"}`);
  const providersRel = cfg.providers ?? "providers.json";
  const providersAbs = path.resolve(identityDir, providersRel);
  console.log(
    `providers: ${providersRel}${pathExists(providersAbs) ? "" : " (missing)"}`
  );
  const definitionChars = definitionCodePoints(effectiveDefinition(cfg.definition));
  console.log(`definition: ${definitionChars === 0 ? "(none)" : `${definitionChars} chars`}`);
  if (cfg.created_at) console.log(`created_at: ${cfg.created_at}`);

  for (const w of persona.warnings) {
    console.error(w);
  }
}
