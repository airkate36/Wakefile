import fs from "node:fs";
import path from "node:path";
import {
  deleteIdentity,
  previewIdentityDelete,
  rebindIdentitySession,
  restoreIdentity,
  type IdentityDeletePreview,
  type IdentityDeleteReason,
} from "../identity-delete.js";
import { AgentIdentityError } from "../errors.js";
import { resolvePaths } from "../config.js";
import { parseArgs, opt } from "../util/args.js";
import { parseJsonText } from "../util/fs.js";

const USAGE = `用法:
  agent-id identity delete <slug> [--dry-run] [--yes] [--force] [--detach-sessions] [--identities-dir <dir>] [--state-dir <dir>] [--json]
  agent-id identity restore <backupDir|backupId> [--identities-dir <dir>] [--state-dir <dir>] [--json]
  agent-id identity rebind <backupId> --session <sessionId> [--identities-dir <dir>] [--state-dir <dir>] [--json]

说明:
  delete  默认预览，不删除任何内容；--yes 才真正删除。
          --force           仅解除「待生效选择」（pending），不动已锁会话。
          --detach-sessions 显式允许解除「已锁会话」（并同时解除待生效选择）；
                            会先把身份与会话锁备份到 trash/identities/<backupId>/，
                            并在 <stateDir>/detached/sessions/ 留下解绑记录；
                            之后可用 restore 或 rebind 恢复。DSH 对话记录不会被删除。
          外部 provider 与损坏的引用文件一律不能被越过。
  restore 恢复身份及备份中全部被解绑的会话锁/待生效选择（目标已存在则拒绝）。
  rebind  仅在当前身份存在且 uid 与备份 manifest 一致时，把备份中某个会话的锁恢复到活动锁目录（目标锁已存在则拒绝覆盖）。`;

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

/** Quote a path or value for a copy-pasteable command line (only when needed). */
function cmdArg(value: string): string {
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(value)) return value;
  return `"${value.replace(/"/g, '\\"')}"`;
}

/** User-runnable restore/rebind commands with the real directories and values, no placeholders. */
function restoreCommand(backupId: string, identitiesDir: string, stateDir: string): string {
  return `agent-id identity restore ${backupId} --identities-dir ${cmdArg(identitiesDir)} --state-dir ${cmdArg(stateDir)}`;
}

function rebindCommand(
  backupId: string,
  sessionId: string,
  identitiesDir: string,
  stateDir: string
): string {
  return `agent-id identity rebind ${backupId} --session ${cmdArg(sessionId)} --identities-dir ${cmdArg(identitiesDir)} --state-dir ${cmdArg(stateDir)}`;
}

/**
 * Session ids of the locks that were just detached, read from the backup we
 * wrote them to (`references/sessions/<file>`). Only those with a usable
 * `session_id` get a concrete rebind command.
 */
function detachedSessionIds(stateDir: string, backupId: string): string[] {
  const dir = path.join(stateDir, "trash", "identities", backupId, "references", "sessions");
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const ids: string[] = [];
  for (const name of names) {
    try {
      const rec = parseJsonText(fs.readFileSync(path.join(dir, name), "utf8")) as Record<string, unknown>;
      const sid = rec?.["session_id"];
      if (typeof sid === "string" && sid.trim() !== "" && !ids.includes(sid)) ids.push(sid);
    } catch {
      /* the lock was still copied to the backup; just no concrete rebind hint for it */
    }
  }
  return ids;
}

function printPreview(
  p: IdentityDeletePreview,
  json: boolean,
  dryRun: boolean,
  paths: { identitiesDir: string; stateDir: string }
): void {
  if (json) {
    console.log(JSON.stringify({ dryRun, ...p }, null, 2));
    return;
  }
  const common = ` --identities-dir ${cmdArg(paths.identitiesDir)} --state-dir ${cmdArg(paths.stateDir)}`;
  console.log(`身份: ${p.name} (${p.identityId})`);
  console.log(`已锁会话: ${p.counts.lockedSessions}  待生效选择: ${p.counts.pendingSessions}`);
  console.log(`外部 provider: ${p.externalProvider ? "有" : "无"}  本地记忆: ${p.hasLocalMemory ? "有" : "无"}`);
  if (p.reasons.length === 0) {
    console.log("可以删除。");
  } else {
    console.log("不能直接删除，原因:");
    for (const r of p.reasons) console.log(`  - [${r.code}] ${r.message}`);
    if (p.externalProvider || p.reasons.some((r) => r.code === "IDENTITY_REFERENCES_CORRUPT")) {
      console.log("存在不可用 --force/--detach-sessions 越过的原因，请先处理。");
    } else {
      if (p.canForce) {
        console.log(`待生效选择可解除后删除（只解绑待生效选择，不动已锁会话）: agent-id identity delete ${p.identityId} --yes --force${common}`);
      }
      if (p.canDetachSessions) {
        console.log(`已锁会话需要显式解绑（会先备份身份与会话锁）: agent-id identity delete ${p.identityId} --yes --detach-sessions${common}`);
        console.log("删除后会打印可直接复制执行的恢复命令（含备份 id 与实际目录）。");
      }
    }
  }
  if (!dryRun) console.log("未删除任何内容（预览）。确认删除请追加 --yes。");
}

export async function run(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === "delete") {
    const { positionals, options } = parseArgs(rest, ["identities-dir", "state-dir"]);
    rejectUnknown(options, ["dry-run", "yes", "force", "detach-sessions", "json", "identities-dir", "state-dir"]);
    if (positionals.length !== 1) {
      throw new AgentIdentityError("INVALID_ARGS", USAGE);
    }
    const slug = positionals[0]!;
    const yes = flag(options, "yes");
    const dryRun = flag(options, "dry-run");
    const force = flag(options, "force");
    const detachSessions = flag(options, "detach-sessions");
    const json = flag(options, "json");
    const { identitiesDir, stateDir } = dirs(options);
    if (dryRun) {
      const preview = previewIdentityDelete({ identitiesDir, stateDir, identityId: slug });
      printPreview(preview, json, true, { identitiesDir, stateDir });
      return 0;
    }
    if (!yes) {
      const preview = previewIdentityDelete({ identitiesDir, stateDir, identityId: slug });
      printPreview(preview, json, false, { identitiesDir, stateDir });
      return 0;
    }
    const result = deleteIdentity({
      identitiesDir,
      stateDir,
      identityId: slug,
      force,
      detachSessions,
      confirm: slug,
    });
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
      const cmds = restoreCommand(result.backupId, identitiesDir, stateDir);
      console.log(`恢复: ${cmds}`);
      if (result.detachedLocks > 0) {
        const ids = detachedSessionIds(stateDir, result.backupId);
        if (ids.length > 0) {
          console.log("单个会话也可单独恢复锁:");
          for (const sid of ids) console.log(`  ${rebindCommand(result.backupId, sid, identitiesDir, stateDir)}`);
        }
      }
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
  if (sub === "rebind") {
    const { positionals, options } = parseArgs(rest, ["session", "identities-dir", "state-dir"]);
    rejectUnknown(options, ["session", "json", "identities-dir", "state-dir"]);
    if (positionals.length !== 1) {
      throw new AgentIdentityError("INVALID_ARGS", USAGE);
    }
    const sessionId = opt(options, "session");
    if (sessionId === undefined || sessionId.trim() === "") {
      throw new AgentIdentityError("INVALID_ARGS", "identity rebind 需要 --session <sessionId>。");
    }
    const json = flag(options, "json");
    const { identitiesDir, stateDir } = dirs(options);
    const result = rebindIdentitySession({
      backup: positionals[0]!,
      sessionId,
      identitiesDir,
      stateDir,
    });
    if (json) {
      console.log(JSON.stringify({ rebound: true, ...result }, null, 2));
    } else {
      console.log(`已恢复会话锁: ${result.sessionId} -> 身份 ${result.identityId}`);
      console.log(`解绑记录: ${result.detachedRecordRemoved ? "已清除" : "不存在或不属于该备份"}`);
    }
    return 0;
  }
  throw new AgentIdentityError("INVALID_ARGS", USAGE);
}

export type { IdentityDeleteReason };
