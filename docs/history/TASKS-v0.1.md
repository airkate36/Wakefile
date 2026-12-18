> 历史存档（v0.1 早期设计），不代表当前实现；当前设计见 ../设计思路.md。

# agent-identity v0.1 任务拆分

> 依据：`DESIGN-v0.1.md`（2026-12-15 定稿）  
> 三个任务按顺序交付；T2 依赖 T1 冻结的 `Provider` 类型，T3 依赖 T1/T2 的核心接口。  
> 当前状态：T1、T2、T3 均已完成并交付（v0.1.3）；本文件仅作任务拆分留档。

## T1 — 核心与 wake

**目标**：做出无需 provider 也能跑的 `agent-id` 最小核心：初始化、查看、人格/交接加载、wake 生成、预览、会话锁、预算裁剪。

**做**
- 初始化 Node ≥22 + TypeScript 项目；`package.json`、`tsconfig.json`、构建脚本、测试脚本；运行时零依赖。
- 实现 `src/cli.ts`、`src/config.ts`、`src/identity.ts`、`src/persona.ts`、`src/handoff.ts`、`src/wake.ts`、`src/session.ts`、`src/util/`。
- `identity.json` / `wake.json` schema 校验；`uid`（UUIDv7）生成；`persona` 缺省/显式数组规则与未引用文件 warning。
- CLI：`init`、`list`、`show`、`wake`（`--dry-run`、`--json`、`--strict`、`--expect-digest`、`--session`）。
- wake 输出模板、码点安全截断、`[truncated]`、`PERSONA_OVER_BUDGET`、`digest`、stderr/stdout 分离。
- 会话锁：`sessions/<sha256(sid)>.json`，`O_EXCL` 绑定、同身份幂等、异身份 `SESSION_IDENTITY_LOCKED`、dry-run 只读检查。
- 单元/集成测试：初始化、persona 排序与列表语义、handoff 缺失、预算/emoji、锁冲突、并发创建、digest、schema 错误。
- 不实现 provider 调用；`include: ["provider"]` 在 T1 可返回空并提示未实现/未配置 provider，但类型与配置加载要留好。

**不得改**：`SPEC-v0.1.md`、`DESIGN-v0.1.md`、`TASKS-v0.1.md`；不碰 `beta/`、`alpha/` 的代码或记忆。

**完成判据**
- `npm test` 全绿；测试覆盖上述所有行为。
- 本地构建后运行：`agent-id init demo` 生成 `identity.json` + `persona/00-base.md` + `handoff.md`；`agent-id wake demo --dry-run` 输出纯 Markdown；`--json` 含 `digest/sections/warnings`。
- 没有 provider、没有网络时成功；超预算与锁冲突有自动测试。

**交付物**：源码、测试、`T1-REPORT.md`（改了什么、测试数、已知限制）。

---

## T2 — Provider 与 MCP

**目标**：实现 provider 契约、内置 local JSONL provider、MCP stdio 客户端，让 wake 可以按 `include: ["provider"]` 取记忆。

**做**
- 冻结并实现 `src/provider/types.ts`、`registry.ts`、`local.ts`、`mcp.ts`。
- `local`：JSONL 读取、大小写不敏感子串检索、`limit`、`MemoryItem[]` 映射；实现 `info()` 与 `recall()`。
- `mcp`：NDJSON JSON-RPC；`initialize → notifications/initialized → tools/list → tools/call`；按 `tools.recall` 映射替换 `$query`/`$limit`；`AbortSignal` 超时与子进程清理；stdout/stderr 分离。
- `providers.json` schema、`default` 选择、trust 闸门（`mcp` 未 `trusted:true` 不启动）、`env` 仅字面量/`${IDENTITY_DIR}`、继承环境最小白名单、隔离声明校验（v0.1 仅 `per-process-env` 可用，`none` 拒绝）。
- CLI：`recall`；wake 中 `include` 的 `provider` 分支；provider 失败默认降级 + warning，`--strict` 非零。
- 测试：local recall、MCP fixture 子进程（预录握手/工具响应）、参数映射、超时杀进程、非法响应、未信任 provider、env 白名单、隔离声明、`default` 缺失/唯一 provider。
- 如环境可用，额外跑一次真实 `agent-memory-mcp` 的 stdio smoke；不可用则测试用 fixture 并在报告中注明。

**不得改**：T1 的 wake 公共行为与输出模板；不改 `beta/`；不引入运行时第三方依赖。

**完成判据**
- `npm test` 全绿（含 T1 全部回归测试）。
- `agent-id recall demo "query"` 在 local provider 下返回 JSON/可读结果；无 provider 返回空提示而非错误。
- `agent-id wake demo --json` 在 `include: ["provider"]` 时含 Memory 段；provider 超时/未信任时返回 persona+handoff 并给 warning；`--strict` 非零。
- 真实 `agent-memory-mcp` 能完成一次 `memory_search` 调用（若本机已安装）；未安装不影响完成判据。

**交付物**：provider 源码、测试、`T2-REPORT.md`。

---

## T3 — 安全、导出与 Demo

**目标**：收口 v0.1 的安全边界、导出/导入和三个可运行示例，供公开发布。

**做**
- `agent-id trust`、`export`、`import`：目录包 + `manifest.json`（SHA-256、bytes、白名单文件）；拒绝绝对路径、`..`、符号链接、非普通文件；校验哈希与 `identity_uid`。
- 导入强制 `providers.json` 中所有 provider `trusted:false`；不启动任何进程；`--as` 改 slug、不改 `uid`；`IDENTITY_ID_CONFLICT`。
- 安全测试：路径穿越、symlink、恶意 manifest、错误哈希、导入 provider 不执行、env 非白名单变量被拒绝、`isolation:none` 被拒、锁并发、persona 超预算、截断不损坏 emoji、`--expect-digest`。
- 三个示例，共用同一角色，仅做增量文件：
  1. `examples/01-persona-only/`：只靠 persona + handoff。
  2. `examples/02-local-jsonl/`：加 `providers.json` + `memory/local-memory.jsonl`。
  3. `examples/03-agent-memory-mcp/`：换 MCP provider，证明换后端不改身份。
- `README.md`：一句话定位、60 秒上手（`agent-id init` → `wake --dry-run`）、三个 demo、核心文件表、Non-goals、安装/构建方式。
- 端到端测试：三示例命令可跑、`export/import` 往返、`npm test` 全绿。

**不得改**：`DESIGN-v0.1.md` 未写的行为；不为过审引入第三方运行时依赖；不接 DSH adapter（留 v0.1.1）。

**完成判据**
- `npm test` 全绿；所有安全测试纳入默认测试集。
- 三条示例命令在干净临时目录可运行，输出与 README 一致。
- `agent-id export` / `import` 往返后 `uid/id/name/persona/wake` 不丢；导入 provider 初始不可信。
- README 首屏能让人不读源码就完成一次 init + dry-run。

**交付物**：安全与导出导入源码、示例目录、README、测试、`T3-REPORT.md`。

---

## 依赖与顺序

1. T1 先做，冻结 `Provider` 类型与 wake 输出模板。
2. T2 接着做，再补真实 MCP smoke。
3. T3 最后做安全/export/import/Demo；如果 T1 的 `export/import` 占位不完整，T3 负责补齐并统一测试。
