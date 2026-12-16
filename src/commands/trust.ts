import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentIdentityError } from "../errors.js";
import { readIdentityJson, resolveIdentityDir } from "../export.js";
import { applyProviderTrust, providerTrustState } from "../provider/trust.js";
import type { ProviderConfig } from "../types.js";
import { parseJsonText } from "../util/fs.js";

export async function run(argv: string[]): Promise<number> {
  const positional = argv.filter((a) => !a.startsWith("--"));
  if (positional.length === 0 || positional.length > 2) {
    throw new AgentIdentityError("INVALID_ARGS", "用法: agent-id trust <id> [provider]");
  }
  const id = positional[0] as string;
  const provider = positional[1];

  const identityDir = resolveIdentityDir(id);
  readIdentityJson(identityDir);

  const provPath = join(identityDir, "providers.json");
  if (!existsSync(provPath)) {
    throw new AgentIdentityError("IDENTITY_MISSING", `未配置 providers.json: ${id}`);
  }

  const raw = readFileSync(provPath, "utf8");
  let parsed: unknown;
  try {
    parsed = parseJsonText(raw);
  } catch {
    throw new AgentIdentityError("SCHEMA_INVALID", "providers.json 不是合法 JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AgentIdentityError("SCHEMA_INVALID", "providers.json 必须是对象");
  }
  const obj = parsed as Record<string, unknown>;
  const providers = (obj.providers ?? {}) as Record<string, unknown>;

  if (provider === undefined) {
    const names = Object.keys(providers);
    if (names.length === 0) {
      console.log("未配置 provider");
      return 0;
    }
    const def = typeof obj.default === "string" ? obj.default : null;
    for (const name of names) {
      const cfg = providers[name];
      const state =
        typeof cfg === "object" && cfg !== null && !Array.isArray(cfg)
          ? (cfg as Record<string, unknown>).type === "mcp"
            ? providerTrustState(cfg as ProviderConfig)
            : (cfg as Record<string, unknown>).trusted === true
              ? "trusted"
              : "untrusted"
          : "untrusted";
      const mark =
        state === "trusted"
          ? "trusted"
          : state === "config_changed"
            ? "untrusted (config changed; re-run trust to confirm)"
            : "untrusted";
      const defMark = name === def ? " (default)" : "";
      console.log(`${name}\t${mark}${defMark}`);
    }
    return 0;
  }

  if (!(provider in providers)) {
    throw new AgentIdentityError("INVALID_ARGS", `provider 不存在: ${provider}`);
  }
  const cfg = providers[provider];
  if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) {
    throw new AgentIdentityError("SCHEMA_INVALID", `provider 配置非法: ${provider}`);
  }
  const rec = cfg as Record<string, unknown>;
  // For mcp providers, only a trust decision that still matches the current
  // config can be revoked by toggling. A stale or missing fingerprint means
  // the config was edited after it was trusted: running trust again confirms
  // the new config and stamps a fresh fingerprint. Local providers never run
  // commands, so a plain boolean toggle is enough for them.
  const isMcp = rec.type === "mcp";
  const wasTrusted = isMcp
    ? providerTrustState(cfg as ProviderConfig) === "trusted"
    : rec.trusted === true;
  if (isMcp) {
    applyProviderTrust(rec, !wasTrusted);
  } else {
    rec.trusted = !wasTrusted;
  }
  writeFileSync(provPath, JSON.stringify(obj, null, 2) + "\n", "utf8");
  console.log(`${provider}: trusted=${rec.trusted === true}`);
  return 0;
}
