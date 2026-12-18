> 历史存档（v0.1 早期设计），不代表当前实现；当前设计见 ../设计思路.md。

# T1 核心实现报告

分支：`feat/core`（起始 HEAD `be9b98d`，本报告提交后见 git log）

## 改了什么

T1（核心链路）全部落地，覆盖 DESIGN-v0.1.md 与 TASKS-v0.1.md 的全部 T1 要求，运行时零依赖，Node ≥22 + TypeScript（NodeNext，源码 import 带 `.js`）。

### 新增源码（`src/`）

| 文件 | 职责 |
| --- | --- |
| `config.ts` | `resolvePaths`：home=`AGENT_IDENTITY_HOME` ?? `~/.agent-identity`；identitiesDir=home/identities；stateDir=home/state |
| `identity.ts` | slug 校验、`identity.json` 加载与校验、identity 目录解析、`listIdentities` |
| `persona.ts` | persona 缺省（`persona/*.md` 字典序）/显式数组/空数组规则、未引用文件 warning |
| `handoff.ts` | handoff.md 读取（缺失/空文件视为无） |
| `session.ts` | 会话锁 `sessions/<sha256(session_id)>.json` 的路径、读取、O_EXCL 原子绑定 |
| `wake.ts` | wake 组装主流程、预算、裁剪、digest、provider 接入、schema 校验 |
| `util/uuid.ts` | UUIDv7 生成与校验 |
| `util/text.ts` | 码点长度、按行边界安全截断 + `[truncated]`、sha256 |
| `util/paths.ts` | 路径必须位于身份目录内的约束与 symlink 逃逸防护 |
| `util/fs.ts` | 文件读写、`wx`（O_EXCL）独占写、目录列表 |
| `util/args.ts` | `--flag`/`--flag value` 参数解析 |
| `commands/{init,list,show,wake,recall}.ts` | 各 CLI 子命令，统一 `run(argv): Promise<number|void>` |

### 关键行为

- **init**：只生成 `identity.json`（含代码生成的 UUIDv7 稳定 uid）、`persona/00-base.md`、`handoff.md`；支持 `--dir`；重复 init 报 `IDENTITY_ID_CONFLICT`。
- **list / show**：按 slug 排序列出；show 输出 uid/id/name 等摘要。
- **wake**：固定顺序 persona→handoff→provider；输出标题/分隔符/标记计入 `max_chars`（默认 2400）预算；按 Unicode 码点安全截断并追加 `[truncated]`，绝不拆坏 emoji；裁剪优先级 provider→handoff，persona 永不截断（超预算只出 persona + `PERSONA_OVER_BUDGET` warning，`--strict` 失败）。
- **digest**：`sha256(最终文本)`；`--expect-digest` 校验，不符报 `DIGEST_MISMATCH`。
- **会话锁**：`sessions/<sha256(session_id)>.json`；`--dry-run` 只读不写；真实 wake 以 O_EXCL 原子绑定，同 uid 幂等，异 uid 报 `SESSION_IDENTITY_LOCKED`，坏锁报 `SESSION_STATE_CORRUPT`；persona digest 变化只给 `PERSONA_CHANGED` warning。
- **provider**：include 显式含 `provider` 时调 `recallForWake`，种子 query=`identity.description`（缺失时用 handoff 前 120 码点，空则 warning 跳过），`limit=5`；非 strict 降级 + warning，`--strict` 或 `on_error=error` 时失败。T2 未合并，stub 返回「未配置 provider」warning，未改 stub。
- **`--json`**：输出 `WakeResult` 的 JSON；stdout 纯 Markdown，warning 只走 stderr。

## 测试数

`npm test` 全绿：**46 个测试通过，0 失败**（`node --test`，覆盖 init/list/show、persona 排序/未引用 warning、handoff 缺失、预算/emoji/截断、PERSONA_OVER_BUDGET、digest、`--expect-digest`、`--json` 分支、dry-run 不写状态、锁冲突/幂等/并发创建、schema 错误、provider 降级与 strict 等）。

## 验证命令

```
cd C:\work\state\tmp\agent-identity-core
npm test
```

## 已知限制

- provider 为冻结 stub，`recall` 命令与 wake 的 provider 段在无 provider 时输出提示/「未配置 provider」warning；真实召回逻辑在 T2 合并后才生效。
- 事件目前仅实现 `session_start`，其余事件名按 DESIGN 处理为 `UNKNOWN_EVENT` warning（`--strict` 报 `SCHEMA_INVALID`）。
- 会话锁文件写 `persona_digest` 后不随 persona 变化更新（按 DESIGN，仅告警 `PERSONA_CHANGED`），同一 session 后续轮次仍沿用首次绑定的 digest。
- 冻结文件（`src/types.ts`、`src/errors.ts`、`src/cli.ts`、`src/provider/index.ts`、`package.json`、`tsconfig.json`、`scripts/run-tests.mjs`、三份设计文档）未改动。
