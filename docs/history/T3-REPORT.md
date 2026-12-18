> 历史存档（v0.1 早期设计），不代表当前实现；当前设计见 ../设计思路.md。

# T3 实现报告 — 安全、导出与示例

分支：`feat/export`　工作区：`C:\work\state\tmp\agent-identity-export`

## 交付内容

| 文件 | 说明 |
| --- | --- |
| `src/export.ts` | 导出：身份目录解析 + 白名单收集 + `manifest.json`（schema/uid/id/文件列表/bytes/SHA-256） |
| `src/import.ts` | 导入：manifest 校验 → 路径/哈希/白名单校验 → 原子复制 → provider 强制 `trusted:false` |
| `src/commands/export.ts` | `agent-id export <id> [--out <dir>]` |
| `src/commands/import.ts` | `agent-id import <dir> [--as <id>]` |
| `src/commands/trust.ts` | `agent-id trust <id> [provider]` |
| `test/export-core.test.ts` | 导出 + 往返 + 路径穿越/symlink/白名单 |
| `test/import-core.test.ts` | 导入校验/哈希/uid 冲突/不执行 provider/无半成品 |
| `test/trust-core.test.ts` | trust 切换/列表/异常分支 |
| `examples/01-persona-only/` `02-local-jsonl/` `03-agent-memory-mcp/` | 三示例，共用同一角色、增量文件 |
| `README.md` | 一句话定位 / 60 秒上手 / 三 demo / 核心文件表 / Non-goals / 安装构建 |
| `T3-REPORT.md` | 本文件 |

## 实现要点

- **导出白名单**：`identity.json` + 所有 `persona/**` + `handoff.md` + `wake.json` + `providers.json`
  + `identity.json` 字段（handoff/wake/providers/persona[]）显式引用的文件。**排除** `memory/`、`state/`、
  `skills/`、`.git`、`node_modules`、隐藏文件（点前缀）。
- **路径安全**：统一 `/` 分隔；拒绝绝对路径、盘符（`C:`）、`..`、`.`、空段、前导 `./`、尾部 `/`；
  导出与导入共用同一套 `isSafeRelativePath`。
- **导入顺序**：先完整校验（manifest schema → 路径 → 包内文件白名单/无夹带 → `identity.json` 的
  `uid`/`id` 与 manifest 一致 → 逐文件 SHA-256 + bytes），全部通过后再原子复制（写临时目录 → `rename`，
  失败清理，不留半成品）。
- **强制不可信**：包内含 `providers.json` 时，所有 provider 的 `trusted` 改写为 `false` 后落盘；
  导入过程不 `spawn`、不 `exec`、不执行脚本、无运行期网络。
- **uid 语义**：导入保留 `uid`；`--as <id>` 只改 slug（目录名 / `id`），不改 `uid`；目标 id 已存在报
  `IDENTITY_ID_CONFLICT`。

## 设计决策（需主线确认）

1. **`trust` 采用「切换」语义**：`trust <id> [provider]` 将目标 provider 的 `trusted` 在 `true ↔ false`
   间翻转（而非只设为 true）。DESIGN 只写「切换 trusted 字段」，未明确方向；翻转是最中性的安全默认，
   且 `trust <id>`（不带 provider）只列出各 provider 的 trusted 状态与 default，不写盘。若主线期望
   「只置真」语义，改一行即可。
2. **最小路径解析内嵌**：本分支未合并 T1 的 `src/config.ts`（身份目录 / `AGENT_IDENTITY_HOME` 解析），
   故在 `src/export.ts` 内实现最小版 `identityHome` / `resolveIdentityDir` / slug 校验，供 export/import/trust
   共用；主线合并后应替换为 `config.ts` 的统一实现（逻辑一致：默认 `~/.agent-identity/`，`AGENT_IDENTITY_HOME` 覆盖）。

## 测试结果

```
$ npm test
✔ 25 pass / 0 fail / 2 skip（symlink 拒绝 ×2，Windows 无符号链接权限）
```

- 覆盖：路径穿越、绝对路径、盘符、`memory/state` 排除、错误哈希、manifest 夹带文件、`identity_uid` 不一致、
  uid 冲突、`--as` 改 slug 不改 uid、导入不执行 provider（标记文件未出现）、导入后 provider 不可信、
  失败不留半成品目录、trust 切换/列表/不存在 provider/无 providers.json。
- **往返**：`uid/id/name/persona/wake/handoff` 全部不丢，provider 强制不可信。

## 已知限制 / 需主线集成点

1. **symlink 拒绝测试在 Windows 被跳过**：`symlinkSync` 需管理员/开发者模式，`trySymlink` 返回 false 时
   `t.skip`。拒绝逻辑用 `lstatSync().isSymbolicLink()`，正确但需 Linux CI 或开发者模式复验。
2. **`env` 非白名单 / `isolation:none` 拒绝**：属 T2（provider 契约）范围，本分支的 export/import/trust
   不涉及 provider 启动；T2 合并后由 provider 层统一校验。
3. **`init`/`wake`/`list`/`show`/`recall` 全链路**：T1/T2 未合并到本分支，示例用 fixture 身份目录构造，
   未跑 init/wake 端到端；合并后主线补端到端（README 已如实说明，未声称跑过不存在的命令）。
4. **路径解析 helper 临时**：见「设计决策 2」，主线需替换为 `config.ts` 统一实现。
5. 未 `push`；仅提交本报告所列 T3 自有文件到 `feat/export`。

## 验证命令

```bash
cd C:\work\state\tmp\agent-identity-export
npm test                        # 编译 + 25 通过 / 2 跳过
npm run build                   # 仅编译
node dist/src/cli.js --help     # 命令列表（含 export/import/trust）
```
