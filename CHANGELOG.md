# Changelog

本文件只记录对外可感知的能力变化；完整历史见 git log 与各版本 tag。

## v1.2.1（2026-12-17）

**可选 bili 共存适配器。** 新增 `src/dsh/bili-adapter.ts`：DSH 适配器启动时若发现 `~/.config/billion-context/billion-context.json`，把 `<!-- wakefile:` 与 `<!-- agent-identity:` 合并进 `compress.protectedUserPatterns`（保留其余设置，原文件备份 `.bak-wakefile-*`），然后按 `port-zone.json` 的 `lanes.dsh`（缺省 18787）POST `/__bili/config/reload`；没有 bili 配置时直接跳过，不创建文件，不阻塞启动。`WAKEFILE_BILI_ADAPTER=off` 可关闭自动适配。测试 624 = 620 通过 / 4 跳过 / 0 失败。

## v1.2.0（2026-12-17）

**Wakefile 统一与协议收口。** npm 包名改为 `wakefile-core`（`wakefile` 已被 npm 上其它项目占用）；DSH 插件 id 保持 `wakefile`。内部协议标识从 `agent-identity` 迁到 `wakefile`：wake 标记 `<!-- wakefile: <uid> -->`、switch 标记 `<!-- wakefile-switch: N -->`、`source.kind="wakefile"`、RPC 通道 `/wakefile`、Client 命名空间/slot/storage（旧 `agent-identity.catalog.v1` 自动迁移）、MCP `clientInfo.name`。旧 wake / 旧 kind / 旧目录 / 旧环境变量保留只读兼容；bili `protectedUserPatterns` 增加 `<!-- wakefile:` 并保留旧标记。历史文档与 v1.1.0 tag 不动。

**身份权威段。** DSH 适配器通过 `ctx.systemPrompt.section` 在 order 10300 动态读取当前会话锁并注入「本会话生效身份（最高优先）」声明，修复显式选青岚时首问被长期记忆带成远的问题（重启后实测首问直接答青岚）。

**自动蒸馏真机修复。** 不再强制 `reasoningEffort:"least"`；把 `prepareCall` 返回的 config 展开到 `stream()`，修复 `INVALID_PREPARED_CALL`。测试 620 = 616 过 / 4 跳过 / 0 失败；DSH 0.3.0-rc.2 完全重启验收通过。

> 2026-12-17：对外名称与 GitHub 仓库由 agent-identity 改为 Wakefile（旧链接自动跳转）。随后包名、CLI（`wakefile`，旧 `agent-id` 别名保留）、插件 id 与状态目录（`~/.wakefile`，旧 `~/.agent-identity` / `AGENT_IDENTITY_HOME` 兼容回退）统一为 Wakefile；内部协议标识也由 `agent-identity` 迁到 `wakefile`（RPC `/wakefile`、wake 标记 `<!-- wakefile: -->`、`source.kind` / Client slot id 同步），旧标识保留只读兼容（旧 wake 仍识别去重、旧目录/旧 env/旧存储键自动迁移）。注意 bili `protectedUserPatterns` 需把旧标记 `["<!-- agent-identity:"]` 改为 `["<!-- wakefile:"]`。

## v1.1.0（2026-12-17）

自动候选回路补全（Phase B）。新增默认关闭的 DSH 空闲蒸馏：会话空闲后经用户配置的 `ctx.llm` 路由从可见对话提炼 memory / definition / soul 候选，逐字核对引文后只写入待审收件箱；`running` 即中止、限额/游标/审计日志、RPC 与 Client「记忆 / 灵魂候选」审阅页签齐全。不会自动接受或自动改记忆、人格、定义。

- 新增 `src/dsh/distill.ts`、RPC `listCandidates` / `decideCandidate`、Client 审阅页签与 locale 键。
- 配置 `distill.mode: "idle"` + 成对 `provider/model` 才启用；默认 `off`。
- `npm test` 612 tests = 608 pass / 4 skip / 0 fail；随后 Wakefile 统一改名并补 7 个 config 用例后为 619 / 615 / 4 / 0。
- 2026-12-17 真机补丁（main，未另打 tag）：`client/client.js` 的模块 Factory id 随包名改为 `wakefile`；`src/dsh/distill.ts` 不再强制 `reasoningEffort: "least"`（DSH 按模型校验，`deepseek-account/deepseek-flash` 只接受 off/low/high/max），并把 `prepareCall` 返回的 `config` 展开进 `stream()` 选项（否则 `INVALID_PREPARED_CALL`）。真机已验 R-1（idle→候选）、R-2（不自动写入）、R-3（隔离 CLI accept→recall；UI reject）、R-7 热重载关闭后不新增日志；R-4~R-6 未逐条验。测试 619 = 615 pass / 4 skip / 0 fail。

## v1.0.0（2026-12-17）

首个正式版。把 v0.1 到 v0.6 的能力收束为一个可推送、可打包、可安装的发布线：**代码不替用户做身份决定，所有身份写入都必须经人显式确认**。

### 核心能力

- **身份与唤醒（v0.1）**：`identity.json` + 分块人格 `persona/*.md` + `handoff.md` + `wake` 提示词；wake 头部带身份优先级声明，支持 `--dry-run`、`--json`、`--strict`、`--expect-digest`、会话锁与 digest。导出/导入可携带人格与记忆往返。
- **记忆 provider（v0.1–v0.5）**：零运行时依赖的 `local` JSONL provider 与 MCP stdio provider；`remember` / `recall` 闭环，支持锚点过滤记忆（`anchor_memory: "chain" | "off"`，沿会话锁追溯最多 32 层，MCP 不支持时明确降级为警告而非扩大召回）。
- **DSH 宿主适配器（v0.1.1–v0.2.1）**：按工作区映射身份；`resume` / `clear` / `compact` 生命周期保持同一身份；原生压缩后按需重建注入；与 billion-context 共存（wake 的 `<!-- agent-identity:` 标记可加入保护列表）。
- **D4 身份定义提议与审阅（v0.4.5–v0.6.0）**：带版本的 `define` 历史；AI 可起草定义提议并附证据，`accept` 是唯一写点，`reject` 只记录决定；过期/冲突/重复有明确错误码；Client「待审提议」支持并排对照、已核实/未核实证据标注与二次确认。MCP 证据如实标为未核实，不伪装校验。
- **D4b 候选回路 Phase A（v1.0.0）**：`candidates.jsonl` 待审候选收件箱，覆盖 `memory` / `soul` / `definition` 三类候选；逐条校验对话原文引用（逐字、去重、上限），`accept` 才写入记忆、`soul/` 或转成定义提议；`author` 只是自称标签。
- **身份一致性评测**：内置 L1 确定性评测 `npm run eval:l1`（12 个场景，隔离临时 home，不读写真实身份目录）；L3 真实模型探针为显式开启、预算受控的可选项。
- **P4 人格包与选择器（v0.3.1–v0.4.4）**：命名人格包（`pack.json` + 显式块清单）读取、校验、预览与选择；DSH Client 新会话可选身份 / 人格包 / 不启用，或接续旧对话并沿用其身份；身份与人格入口对所有工作区生效；跨对话缓存切换不闪 loading；已锁会话可切人格包但不换身份；会话首次注入即写锁。
- **身份删除与恢复（v0.4.4）**：预览引用（锁、待生效选择、外部 provider、损坏记录）并默认阻止误删；删除前备份目录与 manifest；`--force` 只解除待生效选择，解绑已锁会话必须显式 `--detach-sessions`；支持 `identity restore` 与单会话 `identity rebind`。

### 实测环境

- DSH：`0.3.0-rc.2`（唯一真机实测版本；升级检查点与回归清单见 [COMPATIBILITY.md](COMPATIBILITY.md)）
- Node：`>=22`；本次发布门在本机 Node `24.22.1` / npm `11.19.1` / Windows 上跑通
- 测试：`npm test` **571 tests = 567 pass / 4 skip / 0 fail**（4 条 skip 为 Windows 符号链接权限受限的既有用例）
- 发布门另有干净目录 `npm ci && npm test` 与 `npm pack` 产物空目录安装冒烟记录，见交付报告

### 尚未完成（不在 v1.0.0 内）

- **候选回路 Phase B**：对话原文采集、自动蒸馏触发、DSH/Client 候选审阅入口（`ingestCandidates` 的宿主接线）尚未实现；Phase A 只提供纯核心与 CLI `agent-id candidates ...`。
- 不做 LLM 自动起草/自动接受；MCP 来源证据仍为「未核实」；Client 待审提议为并排全文对照，不做逐行 diff。
- 真实 `agent-memory-mcp` 若未声明锚点参数，只验证了降级路径；正路径绑定由 fixture 覆盖。
- P3 S3 backlog 与历史低优先级项未清（详见规划记录），不阻塞发布。
