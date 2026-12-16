import {
  deleteIdentity,
  previewIdentityDelete,
  restoreIdentity,
  type IdentityDeletePreview,
  type IdentityDeleteReason,
} from "../identity-delete.js";
import { AgentIdentityError } from "../errors.js";
import { resolvePaths } from "../config.js";
import { parseArgs, opt } from "../util/args.js";

const USAGE = `用法:
  agent-id identity delete <slug> [--dry-run] [--yes] [--force] [--identities-dir <dir>] [--state-dir <dir>] [--json]
  agent-id identity restore <backupDir|backupId> [--identities-dir <dir>] [--state-dir <dir>] [--json]`;

function rejectUnknown(options: Record<string, string | true>, allowed: string[]): void {
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key)) {
      throw new AgentIdentityError("INVALID_ARGS", `未知参数: --${key}`);
    }
  }
}

function flag(options: Record<string, string | true>, name: string): boolean {
  const v = options[name];
  if (v === undefined) return false;
  if (v === true) return true;
  throw new AgentIdentityError("INVALID_ARGS", `--${name} 不接受取值。`);
}

function dirs(options: Record<string, string | true>): { identitiesDir: string; stateDir: string } {
  return resolvePaths({
    identitiesDir: opt(options, "identities-dir"),
    stateDir: opt(options, "state-dir"),
  });
}

function printPreview(p: IdentityDeletePreview, json: boolean, dryRun: boolean): void {
  if (json) {
    console.log(JSON.stringify({ dryRun, ...p }, null, 2));
    return;
  }
  console.log(`身份: ${p.name} (${p.identityId})`);
  console.log(`已锁会话: ${p.counts.lockedSessions}  待生效选择: ${p.counts.pendingSessions}`);
  console.log(`外部 provider: ${p.externalProvider ? "有" : "无"}  本地记忆: ${p.hasLocalMemory ? "有" : "无"}`);
  if (p.reasons.length === 0) {
    console.log("可以删除。");
  } else {
    console.log("不能直接删除，原因:");
    for (const r of p.reasons) console.log(`  - [${r.code}] ${r.message}`);
    if (p.canForce) console.log("可用 --yes --force 解除锁/待生效绑定后删除（仅备份并解绑，不删除 DSH 对话记录）。");
    else console.log("存在不可用 --force 越过的原因，请先处理。");
  }
  if (!dryRun) console.log("未删除任何内容（预览）。确认删除请追加 --yes。");
}

export async function run(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === "delete") {
    const { positionals, options } = parseArgs(rest, ["identities-dir", "state-dir"]);
    rejectUnknown(options, ["dry-run", "yes", "force", "json", "identities-dir", "state-dir"]);
    if (positionals.length !== 1) {
      throw new AgentIdentityError("INVALID_ARGS", USAGE);
    }
    const slug = positionals[0]!;
    const yes = flag(options, "yes");
    const dryRun = flag(options, "dry-run");
    const force = flag(options, "force");
    const json = flag(options, "json");
    const { identitiesDir, stateDir } = dirs(options);
    if (dryRun) {
      const preview = previewIdentityDelete({ identitiesDir, stateDir, identityId: slug });
      printPreview(preview, json, true);
      return 0;
    }
    if (!yes) {
      const preview = previewIdentityDelete({ identitiesDir, stateDir, identityId: slug });
      printPreview(preview, json, false);
      return 0;
    }
    const result = deleteIdentity({ identitiesDir, stateDir, identityId: slug, force, confirm: slug });
    if (json) {
      console.log(JSON.stringify({
        deleted: true,
        identityId: result.identityId,
        backupId: result.backupId,
        detachedLocks: result.detachedLocks,
        detachedPending: result.detachedPending,
        forced: result.manifest.forced,
      }, null, 2));
    } else {
      console.log(`已删除身份: ${result.identityId}`);
      console.log(`备份: ${result.backupId}`);
      console.log(`解绑: 已锁会话 ${result.detachedLocks}，待生效选择 ${result.detachedPending}`);
      console.log(`恢复: agent-id identity restore ${result.backupId} --identities-dir <dir> --state-dir <dir>`);
    }
    return 0;
  }
  if (sub === "restore") {
    const { positionals, options } = parseArgs(rest, ["identities-dir", "state-dir"]);
    rejectUnknown(options, ["json", "identities-dir", "state-dir"]);
    if (positionals.length !== 1) {
      throw new AgentIdentityError("INVALID_ARGS", USAGE);
    }
    const json = flag(options, "json");
    const { identitiesDir, stateDir } = dirs(options);
    const result = restoreIdentity({ backup: positionals[0]!, identitiesDir, stateDir });
    if (json) {
      console.log(JSON.stringify({ restored: true, ...result }, null, 2));
    } else {
      console.log(`已恢复身份: ${result.identityId}`);
      console.log(`恢复引用: 已锁会话 ${result.restoredLocks}，待生效选择 ${result.restoredPending}`);
    }
    return 0;
  }
  throw new AgentIdentityError("INVALID_ARGS", USAGE);
}

export type { IdentityDeleteReason };
