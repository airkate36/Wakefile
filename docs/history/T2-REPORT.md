> 历史存档（v0.1 早期设计），不代表当前实现；当前设计见 ../设计思路.md。

# T2 Provider 实现报告

分支：`feat/provider`（worktree `C:\work\state\tmp\agent-identity-provider`）
实现范围：DESIGN-v0.1.md / TASKS-v0.1.md 的 T2（provider 层）。

## 改了什么

### 源码（`src/provider/`）

| 文件 | 改动 |
| --- | --- |
| `index.ts` | 把 stub 换成真正的 `recallForWake`。保持 `ProviderWakeInput`/`ProviderWakeOutput` 与 `recallForWake` 导出兼容；新增对 `MemoryItem`/`MemoryProvider`/`ProviderInfo`/`RecallRequest` 的 re-export。 |
| `registry.ts`（新增） | `providers.json` 读取、schema 校验、`default` 选择、provider 构造分发。常量 `DEFAULT_PROVIDERS_FILE` / `DEFAULT_DATA_DIR` / `DEFAULT_RECALL_LIMIT=5` / `DEFAULT_TIMEOUT_MS=3000`。 |
| `local.ts`（新增） | `LocalProvider`：从 `data_dir`（相对身份目录，默认 `memory`）读 `*.jsonl`，大小写不敏感文本子串检索、`limit`、映射 `MemoryItem`、实现 `info`/`recall`；不实现 `remember`/`forget`。 |
| `mcp.ts`（新增） | `McpProvider`：NDJSON JSON-RPC `initialize → notifications/initialized → tools/list → tools/call`；`$query`/`$limit` 替换；AbortSignal 超时并杀子进程；stdout/stderr 分离；无重试；非法响应/非零退出映射为 `AgentIdentityError`。 |

### 测试（`test/`）

- `provider-config.test.ts`（12 个）：no provider、default 选择与缺失、schema 非法、local `data_dir` 越界/绝对路径、local isolation 拒绝。
- `provider-local.test.ts`（7 个）：大小写不敏感检索、limit、默认 `data_dir`、非法行跳过、空 query、目录缺失、source 相对路径。
- `provider-mcp.test.ts`（15 个）：trust 拒绝、isolation 拒绝、缺 command/tool、env 白名单与 `${IDENTITY_DIR}`、成功 recall、`$query`/`$limit`/字面量映射、超时杀进程、非法响应、无重试、非零退出、tool 不在 tools/list。
- `helpers.ts`、`fixtures/mcp-memory-fixture.ts`：MCP stdio 测试夹具（纯 Node，无外部依赖，不联网，不依赖真实 agent-memory-mcp）。

### 冻结文件

未改动 `src/types.ts`、`src/errors.ts`、`src/cli.ts`、`package.json`、`tsconfig.json`、`scripts/run-tests.mjs` 及三份设计文档；未触碰 T1 的 `src/commands/*` 与核心文件。

## 测试

- 总数：**34**，全部通过（`npm test`）。
- 验证命令：`cd C:\work\state\tmp\agent-identity-provider; npm test`

## 关键设计决策

1. **超时归属**：`recallForWake` 持有超时（`AbortController` + `setTimeout`，超时 abort 一个 `AgentIdentityError(PROVIDER_TIMEOUT)`）；`McpProvider.recall` 只监听 `signal`，不自持超时。超时 `timeoutMs = input.timeoutMs ?? providers.<name>.timeout_ms ?? 3000`。
2. **env 白名单**：仅继承 OS 级变量（PATH/SYSTEMROOT/TEMP/HOME/USERPROFILE 等小集合，大小写归一）；其余一律丢弃，除非 providers.json 的 `env` 显式命名。`env`/`args` 值只允许字面量或 `${IDENTITY_DIR}`，其余 `$` 引用（含 `${HOME}`）抛 `SCHEMA_INVALID`。
3. **参数替换**：`tools.recall.args` 中值为精确 `$query`/`$limit` 的键才替换（`$limit` 替换为 number）；其他值走 `${IDENTITY_DIR}` 展开，不做部分替换。
4. **source 规范化**：local 用 `relative(identityDir, abs).replace(/\\/g, "/")`；mcp 用 `mcp:<tool>`；`collectSources` 去重并拒绝绝对路径。

## 已知限制

1. **`${IDENTITY_DIR}` 不强制出现**：DESIGN 示例暗示 mcp `env`/`args` 至少应含一个 `${IDENTITY_DIR}`，但当前实现允许完全不出现（纯字面量 env 也放行），未做「至少一处」的硬校验。
2. **`$query`/`$limit` 仅整值替换**：`"prefix-$query"` 这类部分引用会被 `expandValue` 当作非法变量引用而抛 `SCHEMA_INVALID`（而非静默部分替换），属安全侧的严格处理。
3. **local 非法行静默跳过**：`data_dir` 下非 JSON、非对象、`text` 非字符串/为空的行使被跳过，且不向上层产生 warning（符合 DESIGN「非法行跳过」语义，但用户无从感知被跳过的内容）。
4. **MCP 结果只取 `text` 块**：`content` 中非字符串 `text` 的块被忽略，`source` 一律为 `mcp:<tool>`，不保留服务端返回的 id/created_at/score。
5. **隔离实现**：`per-process-env` 依赖操作系统进程级环境隔离，进程退出后不残留；`none`/`namespace-arg`/`per-identity-dir`（对 mcp）明确拒绝，未实现任何进程池或共享子进程。
