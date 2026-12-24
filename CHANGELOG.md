# Changelog

本文件只记录对外可感知的能力变化；完整历史见 git log 与各版本 tag。

## v1.5.6 — 2026-12-25

**DSH 0.4.0-alpha.1 兼容适配版。** 本机 DSH 已升到 `0.4.0-alpha.1`，原 `engines.dsh: "^0.3.0-rc.2"` 按 semver 不含 0.4.0，被插件市场判 `incompatible-version`。本版仅做范围适配、不引入任何功能变化：

- `engines.dsh` 由 `^0.3.0-rc.2` 放宽为 `^0.4.0-alpha.1`，版本号升至 `1.5.6`。
- 功能与 v1.5.5 完全相同，未改动 `src/`、`dsh/`、`client/` 业务代码。
- 测试 727 = 723 pass / 4 skip / 0 fail（4 skip 为既有 Windows 符号链接权限用例）。

> 真机：2026-12-25 02:37 用户完全重启后确认 Wakefile 1.5.6、dsh-cost-meter 更新成功。
> 发布结果：`v1.5.6` tag 触发的 GitHub Actions run `51646350872` 在 Linux 通过，`wakefile-core@1.5.6` 已发布到 npm，`latest=1.5.6`（含 provenance）。

## v1.5.5 — 2026-12-19

**v1.5.4 的发布修复版。** v1.5.4 tag 的首次 GitHub Actions 发布在 Linux 上失败（722 项中 1 项失败），该版本没有发布到 npm。本版保持同一功能集，并修复发布门暴露的跨平台校验缺口：

- **local provider 的 `data_dir` 跨平台拒绝绝对路径**：无论宿主是 Windows 还是 POSIX，统一拒绝 Windows 盘符（`C:\...` / `C:/...`）、UNC 路径、根相对路径和 POSIX 绝对路径。此前在 Linux 上 `C:\abs\path` 不被宿主 `path.isAbsolute` 识别，会被当成身份目录下的相对名称。
- **回归覆盖**：绝对路径用例扩展为 5 种路径语法，全部要求 `SCHEMA_INVALID`；727 tests = 723 通过 / 4 跳过 / 0 失败（无新增跳过）。

发布结果：`v1.5.5` tag 触发的 GitHub Actions run `50471773658` 在 Linux 上通过 `npm test` 与 `npm publish`；npm registry 的 `latest` 已更新为 `1.5.5`，发布带 SLSA provenance。失败的 `v1.5.4` tag 保留为历史，不移动。

## v1.5.4 — 2026-12-19（未发布）

**记忆 provider 的锚点打通与召回/写入质量。** 合入 v1.5.3（锚点过滤打通）与 v1.5.4（动态查询 + 写入元数据）两部分；功能集最终随 v1.5.5 发布。

### v1.5.3 — 锚点打通

- **会话锚点过滤**：接续旧会话（`--anchor <old-sid>`）时，除普通 Memory 段外额外召回「锚点链」（当前会话 + 沿会话锁追溯的祖先，带环检测、最多 32 层），单独放 `## Anchor Memory (untrusted history)`；与普通召回重复时锚点侧优先去重。
- **按会话归属写入**：`remember --session <sid>` 把 `meta.session_id` 经 `$meta` 绑定发给 MCP provider，由 `agent-memory-mcp 0.3.0` 写入 `source_session`；`recall --anchor` 用 `$anchor_scope` 绑定把会话链过滤下推给后端。
- **安全降级**：MCP 工具 schema 未声明 `anchor_scope` 时报 `ANCHOR_UNSUPPORTED`，wake 只给警告并省略锚点段，**不静默扩成全局记忆**；未声明 `meta` 时 remember 回退为不带 meta 的写入并给 warning。

### v1.5.4 — 动态查询与写入元数据

- **动态召回查询**：wake 的 Memory 段查询优先取显式 `wake --query "词"`；DSH 适配器传入的是净化后的当轮用户文本（`user_message`）。显式查询折叠空白、截断到 400 Unicode 码点、须含字母/数字（含中文），无效或没有时回落 `identity.json.description` > `handoff.md` 头 120 码点。DSH 路径逐 text 块剔除完整 `<system-reminder>...</system-reminder>`，清理后剩下的多块用换行拼接；空块、非用户来源和 wake 切换消息不作为查询。查询文本不进注入正文、不写日志；诊断只记来源（`explicit` / `user_message` / `description` / `handoff` / `empty`）。
- **MCP 聚合结果去重**：普通 Memory 与 Anchor Memory 的 provider 结果都按条目归一化文本去重，锚点侧优先；真实 `memory_search` 返回的「找到 N 条」聚合文本会先拆条，再忽略包装、打分与行首后比较正文。id 缺失或两次召回打分不同不再绕过去重。
- **写入元数据**：`remember --keywords "a,b"`（最多 8 个） / `--importance 0.9` 经 `$keywords` / `$importance` 绑定透传给 provider；调用方传了而 provider 未绑定或工具 `inputSchema.properties` 未声明对应参数时，在写入前报 `MEMORY_FIELD_UNSUPPORTED` 硬错误，**不静默丢弃**。

测试 722 = 718 通过 / 4 跳过 / 0 失败（无新增跳过；4 skip 为既有 Windows 符号链接权限用例）。另用隔离目录与真实 `agent-memory-mcp 0.3.0` 复验：raw recall 的普通/锚点动态分数、wake 去重、keywords/importance 落盘及第 9 个关键词被拒。

发布结果：`v1.5.4` tag 的 GitHub Actions 在 Linux 的 provider-config 用例失败，npm 未发布；修复与首次实际发布见 v1.5.5。

## v1.5.2 — 2026-12-19

**六项黑盒修复。** 收敛 2026-12-19 四份 AI 用户试用报告（olduser / newbie / critic / strategist）里的 P0/P1/P2 问题；不新增能力，只修体验与安全小口径。

- **双目录回退与提示**：身份根目录选择从「目录是否存在」改为「可列出身份数」。`~/.wakefile` 存在但列不出身份而旧 `~/.agent-identity` 有身份时，回退旧库，不再静默显示空列表；两库都有身份时用新库，并向 stderr 提示旧库位置与身份数（不污染 stdout JSON）。
- **local provider 可删**：`identity delete` 不再把内置 `type:"local"` 误判为外部 provider；带本地记忆的身份可直接删除（仍先备份）。真正的 mcp / 未知 provider 仍不可越过。
- **export 校验 providers、import 接受父目录**：`export` 写盘前校验 `providers.json`（坏 schema 非零退出、不留半成品包）；`import <dir>` 现接受导出包的父目录，自动向下找唯一 `<id>-identity/`，多候选列清单不猜、零候选报「缺少 manifest.json」。
- **soul migrate 全坏不写空版本**：所有 legacy `soul/*.md` 头部都无法解析时非零退出、不写空 v1，错误里带可抄头部格式；已有版本且条目全存在保持 unchanged 幂等。头部格式：`<!-- candidate <id> | accepted at <ISO> | evidence: N quotes (transcript) -->`。
- **wake dry-run 中性提示**：dry-run 提示改为中性 `dry-run: preview only; nothing was written.`，不再无条件打「output contains private content」的吓人警告；仍不落盘。
- **show empty/missing 与 recall 无 provider 非零**：`show` 区分 0 字节 handoff 标 `(empty)` 与缺失标 `(missing)`，providers.json 不存在标 `(missing)`；`recall` 无 provider 时退出码 1（与 `remember` 对齐），不再 exit 0 假装成功。

测试 702 = 698 通过 / 4 跳过 / 0 失败（新增双目录、soul migrate 全坏、命令口径回归等用例）。

已发布：GitHub tag `v1.5.2`、npm `wakefile-core@1.5.2`（latest）。`awesome-dsh-plugin` 的条目已收录；客户端插件市场的索引刷新与 npm 关联由目录站自动更新。

## v1.5.1（2026-12-18）

**能力可停用。** 能力页已启用项新增低权重「停用」按钮（非危险样式，因为不删数据）；点击后持久化 override 为 `false`、立即隐藏对应页签/入口，停用后仍可在能力页重新启用。停用只隐藏入口，不删除任何数据文件、人格包、灵魂或 provider。

已在 DSH `0.3.0-rc.4` 完全重启后真机验收：徽章 1.5.1、起步 4 页签、启用「灵魂」出现页签、停用后隐藏、重新启用恢复。

测试 676 = 672 通过 / 4 跳过 / 0 失败（无新增用例）。

## v1.5.0（2026-12-18）

**设置页改版（v4 设计稿）。** DSH「设置 → Wakefile 设置」改为成长式渐进导航：起步只显示概览 / 身份 / 会话 / 系统，右上「＋ 添加能力」逐步启用记忆 / 整理 / 人格 / 灵魂等能力页签；能力开关按身份持久化（capability persist），隐藏页签被选中时自动回落到概览。

**可编辑灵魂。** 灵魂页支持新建（含 6 个一键模板与 3 问草稿引导）、编辑（行内红/绿 diff 预览）、删除与「回到此版」回滚；写入经新增 `writeSoul` RPC（`expectVersion` 冲突报 `SOUL_VERSION_CONFLICT` 且不写）。概览页展示身份摘要。

**查看对象与身份解耦。** 设置页的身份选择器只切换「当前查看对象」，不改变当前会话已锁定的身份。

测试 676 = 672 通过 / 4 跳过 / 0 失败（新增 6 个 `writeSoulVersion` 核心测试；RPC_ENDPOINTS 断言补 `writeSoul`）。

## v1.4.1（2026-12-18）

**迁移与降级补强。** `wakefile soul migrate` 不再拒绝已有 active/history 的身份：按 id/candidate_id 只追加缺失 legacy 条目为新版本，无缺项为幂等 no-op。wake 读取坏 soul 时默认降级为跳过灵魂节并给 `SOUL_UNAVAILABLE` 警告；`onError: error` 或 `--strict` 仍报原错误。

测试 670 = 666 通过 / 4 跳过 / 0 失败（新增 strict 坏 soul 与损坏态已有版本 migrate 回归）。

## v1.4.0（2026-12-18）

**灵魂候选解禁。** Client「候选整理」与候选审阅页不再把 `soul` 候选置灰为「后续版本」：灵魂候选与记忆候选并列列出、可勾选「灵魂」参与整理、可接受/拒绝；接受灵魂候选会新增灵魂版本（`soul/active.json` + `soul/history.jsonl`）并提示「灵魂版本更新为 vN」。灵魂仍默认关闭，绝不自动接受。全局设置页整理 kinds 复选框与保存过滤同步放开 `soul`。

**灵魂 CLI 与注入。** `wakefile soul show|history|revert|migrate` 查看/回滚/迁移灵魂；wake 默认 include 含 `soul`；导出/导入携带灵魂版本。

测试 668 = 664 通过 / 4 跳过 / 0 失败。

## v1.2.3（2026-12-18）

**DSH 原生设置入口。** DSH「设置」左侧新增「Wakefile 设置」，复用新会话齿轮内的管理面板（管理身份、管理人格包、候选整理），不复制状态机、不改变当前对话已做的身份选择；未打开会话时显示提示。

**内嵌面板修复。** `embedded` 模式下不再由初始 effect 把界面重置为关闭，也不注册外部点击/滚动关闭监听；齿轮弹层行为保持不变。真机通过：完全重启后原生设置中打开「Wakefile 设置」，面板正常渲染并能打开「管理身份」。

测试 626 = 622 通过 / 4 跳过 / 0 失败（新增 1 条内嵌面板不退出的回归测试）。

## v1.3.0（2026-12-18）

全局设置页：DSH 原生设置 → Wakefile 设置 现为不绑定会话的七页签面板（身份、人格、记忆、整理、会话、连接、系统），显示每个身份的提供方、锚点记忆、唤醒注入、自动整理、工作区映射与本机 bili 状态，并提供写操作。

补全系统页的导入/导出、定义历史回滚、回收站恢复/清除；身份页支持编辑定义、导出与历史回滚；人格包可编辑自定义包；工作区映射可在会话页增改。

## v1.2.2（2026-12-18）

**减法：把日常入口收回到身份。** 新会话页只保留「身份」「人格」两个切换和设置齿轮；人格控件仅在有非默认人格包时显示。身份编辑/删除、人格包管理、候选整理全部从新会话入口移到设置里。

**候选整理合并入口。** 设置内新增「候选整理」：自动整理默认关闭，可手动「现在整理」；内部 `distill.kinds` 默认由 `[memory, soul]` 改为 `[memory]`。普通设置用固定中文选项（记忆默认开、身份定义默认关、灵魂置灰「后续版本」）；`soul` 候选暂不暴露。底层候选与定义提议存储/API 未合并。运行时可从 Host 配置读取，经 `setDistillSettings`/`runDistillNow` RPC 持久化到 state 的 override。

**文档减法。** README 579 → 150 行；旧版 README 全文追加进本文件；v0.1 的 6 份旧文档移入 `docs/history/`；新增 `docs/进阶说明.md`。测试 624 = 620 通过 / 4 跳过 / 0 失败。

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

---

## 历史版本说明（README 原文存档，v0.1–v1.2.1；2026-12-18 迁入）

> 以下为精简前 README 的完整原文，仅把标题层级整体下调两级以并入本文件；内容未删改，保留作历史记录。旧文档中提及的 `DESIGN-v0.1.md`、`SPEC-v0.1.md`、`TASKS-v0.1.md`、`T1-REPORT.md`、`T2-REPORT.md`、`T3-REPORT.md` 已移至 `docs/history/`。

### Wakefile

> 项目、GitHub 仓库、包名、CLI 与插件 id 已统一为 **Wakefile** / `wakefile`。旧 CLI `agent-id`、旧环境变量 `AGENT_IDENTITY_HOME`、旧目录 `~/.agent-identity` 仍自动兼容（回退），见下方「兼容说明」。

[GitHub](https://github.com/airkate36/Wakefile) · [CHANGELOG](https://github.com/airkate36/Wakefile/blob/main/CHANGELOG.md) · [COMPATIBILITY](https://github.com/airkate36/Wakefile/blob/main/COMPATIBILITY.md)

> 一句话定位：**把「一个 AI 助手」打包成可携带、可导出、可复刻、可换后端的身份目录** —— persona + handoff + wake 提示词 + 记忆 provider，都在一个文件夹里，往返不丢人格。

`Wakefile`（CLI `wakefile`，旧 `agent-id` 别名仍可用）是一个零运行时依赖的 Node CLI。v0.1 提供：初始化 / 查看 / wake 生成（dry-run、json、strict、digest）/ 会话锁 / 本地 JSONL 记忆 / MCP stdio 记忆 / 导出导入；v0.1.1 增加 DSH 宿主适配器；v0.1.2 在 wake 头部加身份优先级声明，避免旧长期记忆（如 meow-memory）里的名字把当前会话身份盖掉；v0.1.3 增加按 DSH 工作区映射身份（`identityByWorkspace`），未映射的工作区不注入身份；v0.2.0 增加 DSH 生命周期身份保持：`resume`/`clear`/`compact` 先查当前可见消息，已在就不重复，原生压缩（含 `/compact`）把 wake 压掉则重建并重注同一身份；v0.2.1 补上记忆写入闭环：内置 `local` provider 可写（`remember` 追加 JSONL、幂等），MCP provider 支持 `tools.remember` 绑定（真实 `agent-memory-mcp` 的 `memory_remember`），新增 CLI `wakefile remember <id|path> "内容"` 只写当前唯一生效的 provider；`--version` 与 MCP clientInfo 统一读 `package.json` 版本；v0.3.1 增加新会话身份选择界面（P3-beta Client）：DSH web 插件通过 Host RPC `/wakefile` 读写待生效选择，首条消息前可在会话头部选择身份 / 不启用 / 接续旧对话，并新建身份。

---

#### Quick start（v1.2.1）

需要 **Node >= 22**（已测 DSH `0.3.0-rc.2`，兼容声明与升级回归见 [COMPATIBILITY.md](https://github.com/airkate36/Wakefile/blob/main/COMPATIBILITY.md)）。

```bash
git clone https://github.com/airkate36/Wakefile.git
cd Wakefile
npm ci
npm test                     # tsc 编译 + 全量测试
node dist/src/cli.js --help
node dist/src/cli.js init demo --dir ./.demo
node dist/src/cli.js wake ./.demo --dry-run
```

`init ... --dir ./.demo` 只写入当前目录下的演示身份，不碰 `~/.wakefile`；演示完可删除 `./.demo`。不传 `--dir` 时身份默认位于 `~/.wakefile/identities/<id>`（可用 `WAKEFILE_HOME` 覆盖，旧 `AGENT_IDENTITY_HOME` 仍兼容）；若 `~/.wakefile` 不存在而旧 `~/.agent-identity` 存在，自动回退到旧目录，不丢已有身份。

**兼容说明（旧协议标识保留只读兼容）**：内部协议标识已统一为 `wakefile`——Host RPC 通道 `/wakefile`、wake 头部标记 `<!-- wakefile: <uid> -->`、`source.kind === "wakefile"`、Client 模块/slot id（`wakefile.picker`、`wakefile-popover` 等）。旧标识（`/agent-identity`、`<!-- agent-identity:`、`source.kind === "agent-identity"`、`agent-identity.picker` 等）保留**只读兼容**：已有会话里的旧 wake 仍被识别去重、旧 `agent-identity.catalog.v1` 存储键自动迁移，不误重注入、不丢数据。v1.2.1 起，检测到 bili 用户配置时适配器会自动把 `<!-- wakefile:` 与旧的 `<!-- agent-identity:` 合并进 `compress.protectedUserPatterns` 并请求 bili 热重载；未装 bili 时直接跳过，走 DSH 原生压缩路径。不想自动改配置可设 `WAKEFILE_BILI_ADAPTER=off`。

##### v1.2.1 新增

- 可选 bili 共存适配器：启动时检测 `~/.config/billion-context/billion-context.json`，只把两个 wake 保护前缀合并进 `compress.protectedUserPatterns`（保留其它设置、先备份为 `.bak-wakefile-*`）并向 `http://127.0.0.1:<port>/__bili/config/reload` 发一次 POST；无 bili 配置时为空操作，永不阻塞启动。`WAKEFILE_BILI_ADAPTER=off` 可关闭。

##### v1.2.0 有哪些

- 身份目录、persona 分块、handoff、wake（dry-run / json / strict / digest / 身份优先级声明）与会话锁；
- `local` JSONL 与 MCP stdio 记忆 provider、`remember` / `recall`、锚点过滤记忆；
- DSH 宿主适配器：工作区映射、生命周期身份保持、压缩后重注、bili 保护标记共存；
- 新会话身份 / 人格包选择器、接续旧对话、命名人格包管理与身份删除 / 备份恢复；
- D4 身份定义提议与待审提议（证据校验、人显式接受）；
- 候选回路 Phase A（收件箱 + `wakefile candidates ...`）与 Phase B（DSH 空闲蒸馏，默认关闭；只进待审、不自动接受）及 L1 身份一致性评测（`npm run eval:l1`）。

完整汇总、实测环境与已知限制见 [CHANGELOG.md](https://github.com/airkate36/Wakefile/blob/main/CHANGELOG.md)。

---

#### 60 秒上手

```bash
### 0. 安装与构建（Node >= 22）
npm i
npm test          # 编译 + 跑测试

### 1. 初始化一个身份
node dist/src/cli.js init nova
###    生成 ~/.wakefile/identities/nova/identity.json + persona/00-base.md + handoff.md

### 2. 试跑唤醒（不落盘，只打印提示词）
node dist/src/cli.js wake nova --dry-run

### 3. 写入一条记忆（需要 providers.json；格式见 examples/02-local-jsonl）
node dist/src/cli.js remember nova "用户偏好中文回答"
```

---

#### 人格包 / 积木（v0.4.0 P4-D2 数据层/校验/预览 + D3a 新会话选择）

> 版本号现为 `0.4.1`（本批 D2/D3a 只加能力；D3.2 见下文）。D2 做了**命名人格包**的读取、校验与预览；
> D3a 把人格包接入新会话选择的数据层 / CLI / DSH Host：`pending`、`SessionLock`、wake 与
> DSH RPC 都带可选 `persona_pack`（缺省 / 空 / `"default"` 都是 `default` = 老 `persona` 规则）。
> 写盘时 `default` 省略，旧 pending / 旧 lock 完全兼容。
> **D3a 不做**：`client/client.js` 的选择器 UI（D3b）。
> **D3b 已接**：身份菜单里的「人格包」子视图、`select` 带 `personaPack`、hero chip 非 default 标记（见下文「D3b Client 行为」）。

##### 目录与 `pack.json`

```
identities/<id>/
├─ persona/*.md                 # 老规则；隐含的 default 包
├─ persona-packs/
│  └─ concise/
│     ├─ pack.json              # schema 1（UTF-8）
│     ├─ 00-base.md
│     └─ 01-examples.md
```

```json
{
  "schema": 1,
  "slug": "concise",
  "name": "简洁",
  "description": "短句、少铺垫",
  "blocks": ["00-base.md", "01-examples.md"]
}
```

规则：

- 必填：`schema: 1`、`slug`、`name`（非空字符串）、`blocks`（非空字符串数组，按数组顺序拼装）。
- 可选：`description`（字符串）。**未知顶层字段忽略**（向前兼容），必需字段类型错误 / 非法 JSON / 非 UTF-8 一律失败。
- `slug` 必须等于目录名，且沿用现有 identity id 规则 `[a-z0-9][a-z0-9-]{0,47}`（只小写字母/数字/连字符）。
- `default` 是**保留** slug：代表老身份的隐含默认包（内容 = `loadPersona(identityDir, identity.persona)`，含未引用文件 warning）。出现 `persona-packs/default/` 视为冲突，明确报错 `SCHEMA_INVALID`。
- `blocks` 每项是相对该包目录的普通 `.md` 路径：不许绝对路径、盘符、`..`、空段，不许符号链接（路径上任何一段是链接都拒绝），必须是已存在的普通文件；否则报错并指出包 slug。
- 新包**只按 manifest 的 `blocks`** 拼装，不自动收集目录里未列出的 `.md`；块之间用 `\n` 连接，整体 `trimEnd()`。块内容原样读取（合法 UTF-8，空文件允许、按空块参与拼接）。
- `persona-packs/` 不存在视为零个新包，老身份完全无感。`persona-packs/` 本身若是符号链接或非目录，报错而不静默跳过。
- 坏包不跳过：`list` 全量校验所有包，遇坏包失败并给出包 slug；`preview --pack <slug>` 与 `wake --dry-run --persona-pack <slug>` 只校验被请求的包（缺省 `default` 只看老 persona，不被无关坏包拖死）。缺 `pack.json`、schema 错、slug 不匹配、空 `blocks`、缺块等均报错。
- 读取只读：不写文件、不写 session/lock/pending、不联网。
- 导出/导入：`persona-packs/` 下所有普通文件随身份一起导出并进入 manifest；导入沿用安全规则（白名单 `persona-packs/`、拒绝符号链接与越界路径）。编辑/新建包本轮只靠文件编辑，没有 CLI 写命令。

##### CLI

```bash
### 列包：default 在前，其余按 slug 字典序；文本含 slug / name / 块数 / 是否 default
node dist/src/cli.js persona list nova [--json]

### 预览某包：文本模式先打印拼好的正文，末尾附 pack / chars / max_chars / over_budget / sources
node dist/src/cli.js persona preview nova --pack concise [--json]
node dist/src/cli.js persona preview nova            # 缺省 --pack default = 老 persona 结果

### 可选：带该 persona 节渲染 wake。dry-run 不落盘/不写锁；非 dry-run（带 --session）按该包渲染并写锁。
### D3a 起允许不带 --dry-run；--persona-pack 缺省仍是 default（有待生效 pending 时按 pending 的包）。
node dist/src/cli.js wake nova --dry-run --persona-pack concise
node dist/src/cli.js wake nova --session s-1 --persona-pack concise
```

- `--json` 输出稳定可解析 JSON（只走 stdout；错误走 stderr 非零退出）。`preview --json` 字段：`identity_id`, `pack:{slug,name,description,isDefault}`, `blocks`（manifest 原文顺序）, `text`, `chars`, `max_chars`, `over_budget`, `sources`（身份相对 posix 路径，按拼装顺序）, `warnings`。`list --json` 每项：`slug`, `name`, `description`, `blocks`, `sources`, `isDefault`。
- `chars` 是 `text` 的 Unicode 码点数（`Array.from(text).length`），与 wake 计字口径一致。
- 预算口径：读身份 `wake.json` 的 `events.session_start.max_chars`，缺省退回 `defaults.max_chars`，再缺省用代码默认 2400（与 wake 解析一致）；`over_budget = chars > max_chars`。预览不会新建 wake 锁或写任何 state。
- 错误：用法/校验非零退出，stderr 一行 `CODE: message`；`--json` 时 stdout 不混入错误 JSON。
- 本命令的名字是 `persona`（不是 `personas`），子命令 `list` / `preview`；`wakefile --help` 已列出。

---

#### 身份定义栏（definition，D1 数据 + CLI + wake + Client）

> 版本号现为 `0.4.1`（D1 本身只加能力）；这是 v0.4.0 / P4 D1 的 **D1a + D1b**。D1b 已在 DSH Client 接上：新建身份表单有可选的多行「身份定义」，身份列表每行有「编辑」入口；Host RPC 增加 `setDefinition` 并让 `createIdentity` 接受可选 `definition`（见下文 P3-beta 节）。

##### 数据

- `identity.json` 新增**可选**字段 `definition?: string`（`IDENTITY_KEYS` / schema 放行，非字符串报 `SCHEMA_INVALID`）。旧身份没有这个键时行为与 v0.3.1 完全相同。
- 文本就存在 `identity.json` 内，不新建 `definition.md`，不当作路径；不改 `uid`/`persona`/`name`，也不写记忆库。
- 空串 / 仅空白视同「未写定义」：`identity.json` 里不留这个键，wake 不出现该节，不回显空节也不多空行。
- 非空正文**原样**保存与注入（换行、缩进、末尾换行都不改写）。
- **软上限 800 个 Unicode 码点**（建议 300–800 汉字；emoji 等代理对按 1 个码点算）。超过不拒绝、不截断，CLI/wake 给出 `DEFINITION_OVER_SOFT_LIMIT` warning；不超过无 warning。
- 版本历史存 `identityDir/definition-history.jsonl`：一行一个 JSON `{version, at, author, reason?, text}`，`version` 从 1 连续递增，`at` 为 ISO 时间；**版本 0 是隐含的「空」**，不落盘。`identity.json.definition` 是当前唯一显示/注入源。

##### CLI：`wakefile define`

```bash
wakefile define show <id|path> [--json]                 # 默认纯文本原样打印（空定义输出空行、退出 0）
wakefile define set <id|path> --author user|agent --expect-version <n> [--reason <text>] (--text <text> | --file <path> | --stdin) [--json]
wakefile define history <id|path> [--json]              # 版本升序；文本模式截断预览并提示，JSON 给全文
wakefile define revert <id|path> <version> --author user|agent --expect-version <n> [--reason <text>] [--json]
```

示例：

```bash
node dist/src/cli.js define show nova --json
### {"identity_id":"nova","version":0,"definition":""}
node dist/src/cli.js define set nova --author user --expect-version 0 --reason "初版" --text $'我是 Nova。\n先查证，再回答。'
node dist/src/cli.js define set nova --author agent --expect-version 1 --file ./def.txt
printf '第三版定义\n' | node dist/src/cli.js define set nova --author agent --expect-version 2 --stdin
node dist/src/cli.js define history nova --json
node dist/src/cli.js define revert nova 1 --author user --expect-version 3 --reason "回滚"
node dist/src/cli.js define revert nova 0 --author user --expect-version 4   # 清空（追加一条空文本的新版本）
```

- `set`: 必须给 `--author user|agent`、`--expect-version <n>` 和唯一的来源（`--text` / `--file` / `--stdin`；`--file -` 等同 `--stdin` 从 stdin 读）。空白定义允许，等同清空（版本仍 +1，wake 不再注入该节）。
- `--json` 成功回执：`{identity_id, version, at, author, reason, definition}`（`reason` 无故为 `""`）；`revert` 另带 `restored_from`。文本模式 stdout 一行回执含 `version N`。
- `history --json`：`[{version, at, author, reason, text}]`，`reason` 无故为 `""`，`text` 为全文。
- `--expect-version` 必填：首次写当前版本为 0；写前在锁内重读 `identity.json` 与历史，不符报 `DEFINITION_VERSION_CONFLICT`，不写任何文件、exit 非 0。相同 expect 的并发写只允许一个成功（目录内 `.definition.lock` 单写者串行 + 重读比对；超时同样报 conflict）。定义锁与提案锁（`.definition-proposals.lock`）均由 `src/util/async-lock.ts` 异步获取：`setDefinition` / `revertDefinition` / `suggestDefinitionProposal` / `acceptDefinitionProposal` / `rejectDefinitionProposal` 返回 Promise，等待其它写者时用 `setTimeout` 退避、不阻塞事件循环（不再用 `Atomics.wait`）；陈旧锁（mtime 超过 15 秒）照旧回收。超时报错会带上锁文件绝对路径，便于定位是谁占着锁。
- `revert <version>`：取该版本 `text`（`0` = 空）**追加一条新版本**（`author` = 本次操作者、`version` = 当前 +1），不删历史、不改旧记录；版本不存在报 `DEFINITION_VERSION_NOT_FOUND`，不改文件。
- 写盘：两个文件先分别在同目录写临时文件 `.<name>.<pid>.<rand>.tmp` 并 fsync，再 rename 替换；历史写成功而 `identity.json` 替换失败时回滚历史到旧内容，不留半行/半份。
- `init` 可选 `--definition <text>` / `--definition-file <path>`（二选一）：非空则写入 `identity.json.definition`，并在 `definition-history.jsonl` 记版本 1（`author: "user"`、`at` 同 `created_at`）；不加或空白时与 v0.3.1 一样（无 `definition` 键、无历史文件）。
- `show` 文本输出新增一行 `definition: (none)` 或 `definition: <N> chars`。

错误码：`DEFINITION_VERSION_CONFLICT`（expect-version 不符 / 等锁超时）、`DEFINITION_VERSION_NOT_FOUND`（revert 目标版本不存在）、`DEFINITION_INVALID`（author 非法、来源缺失或多个、文件读不到、历史文件/记录损坏）、`INVALID_ARGS`（缺 `--expect-version` / 非整数 / 目标版本非法 / 未知选项）、`IDENTITY_MISSING`、`SCHEMA_INVALID`。warning `DEFINITION_OVER_SOFT_LIMIT` 仅写 stderr，退出码仍为 0。

##### Wake 注入

- `WakeInclude` 扩为 `"persona" | "definition" | "handoff" | "provider"`；**默认** `include` 增加 `definition`（默认 `persona → definition → handoff`，`provider` 仍 opt-in）。身份目录里存在 `wake.json` 时会自动读取（`identity.json` 不写 `wake` 字段也生效；显式 `wake` 可指向其他相对路径）。`wake.json` 里显式写了 `include` 且未列 `definition` 时，按显式配置**不注入**定义。
- 非空 `definition` 独立成节 `## 身份定义`（标题下空一行，正文原样），位置固定：**`## Persona` → `## 身份定义` → `## Handoff` → `## Memory (untrusted history)`**。不混进 persona，不叫 Persona。`definition` 为空/缺失则该节完全不出现。`WakeResult.sections` 新增 `{kind: "definition", chars, truncated, sources: ["identity.json"]}`。
- 预算口径（2026-12-17 起）：`max_chars` 是软预算，**内容超出就自动加预算**，不再截断或丢段。persona、definition、handoff、provider、anchor 全部按固定顺序整节原样保留；`WakeSection.truncated` 恒为 `false`，文本里不会出现 `[truncated]`。实际超出 `max_chars` 时 `WakeResult.warnings` 追加一条 `WAKE_OVER_BUDGET: content needs <实际码点数> code points, max_chars <配置值> auto-raised to <实际码点数>`；`--strict` 不因预算失败。旧的 `PERSONA_OVER_BUDGET` / `DEFINITION_OVER_BUDGET` 错误码保留在类型里但不再由 wake 产生。`persona preview` 的 `over_budget` 仍只表示「包正文码点数 > 配置的 max_chars」，wake 本身不再受它限制。
- 旧身份（无 `definition`）的 wake 输出与 v0.3.1 字节级一致（单测快照比对文本与 digest）。
- 定义超过 800 码点时，wake 的 `warnings` 含 `DEFINITION_OVER_SOFT_LIMIT: definition is <N> Unicode code points (soft limit 800); saved/kept in full`；CLI `wake` 在非 `--json` 模式把 warnings 打到 stderr（`--json` 时在结果的 `warnings` 字段里），不阻断 wake。

##### 导出 / 导入

`definition` 在 `identity.json` 内随包自动保留；`definition-history.jsonl` 也已加入导出白名单并随 `manifest.json` 校验哈希/字节数。导回时先校验历史内容（JSONL 可解析、版本从 1 连续递增、author/text 合法），损坏则报 `DEFINITION_INVALID` 且不创建目标目录；导入成功后历史保留，可继续 `define revert` 到导入前的版本。导出的历史**不重写** `version`/`at`/`author`，因此仍是原版本序列（导入时 `--as` 换 slug 不改变历史）。

加 `define` 后 CLI 命令集合：`init` / `list` / `show` / `define` / `wake` / `recall` / `remember` / `trust` / `export` / `import` / `choice` / `persona`。若想用 `wakefile` 这个命令名，可在本目录执行 `npm link`。`remember` 只写 `providers.json` 当前生效的那一个 provider（`default`，或仅有一个 provider 时的那个）；没有 provider、或该 provider 不支持 remember 时失败退出（非零），不会假装成功。

导出 / 导入 / 信任管理（未 `npm link` 时把 `wakefile` 换成 `node dist/src/cli.js`）：

```bash
node dist/src/cli.js export nova                # 导出到 ./nova-identity/
node dist/src/cli.js import ./nova-identity     # 导回，provider 强制不可信
node dist/src/cli.js import ./nova-identity --as nova2   # 换 slug，uid 不变；原 uid 仍被别的 slug 占用则报 IDENTITY_UID_CONFLICT
node dist/src/cli.js import ./nova-identity --as nova2 --keep-uid   # 显式故意克隆同一 uid（共用会话锁/记忆命名空间，风险自担）
node dist/src/cli.js trust nova                 # 列出 provider 及 trusted 状态
node dist/src/cli.js trust nova local           # 切换 local 的 trusted（true ↔ false）
node dist/src/cli.js trust nova agent-memory    # 确认 mcp 的当前配置并写入 trusted_fingerprint；再跑一次则撤销
```

- **trust 绑定配置指纹**：`mcp` provider 只有 `trusted: true` 且 `trusted_fingerprint` 等于当前配置（除 `trusted` / `trusted_fingerprint` 外全部字段：`type`/`command`/`args`/`env`/`isolation`/`timeout_ms`/`tools`/`data_dir`，键排序后 sha256）的摘要时才会启动。手改 `providers.json` 里的命令、参数、环境变量、工具绑定或超时都会让旧指纹失配，下一次调用报 `PROVIDER_UNTRUSTED`（消息提示 config changed），必须重新执行 `wakefile trust <id> <provider>` 确认新配置。
- `trust <id>` 列表里失配的 mcp 显示为 `untrusted (config changed; re-run trust to confirm)`；`trust <id> <provider>` 对未受信任/指纹失配的配置是「确认并打指纹」，对仍有效的受信任配置是「撤销并删除指纹」。
- 导入时 `providers.json` 的每个 provider 都被强制 `trusted: false` 且删除 `trusted_fingerprint`；`trust` 命令只写配置文件，不启动 provider、不执行命令。

---

#### DSH 宿主适配器（v0.1.1 起）

先构建本包（`npm run build`），再用 DSH 的 Plugins → Add plugin 选择本目录（或 `plugin_manager` 的 `install_bundle { target: "<本仓库目录>" }`）。包内 `dsh/cordis.patch.yml` 是一个 Host bundle：装好后，每个 `source = startup` 的新会话在创建完成前都会按身份目录的 `wake.json` 生成 wake，并通过 `agent.inject()` 注入。核心的 identity / persona / handoff / provider recall / 会话锁仍在 CLI 和插件之间共用。

适配器配置写在 `dsh/cordis.patch.yml` 的 `config`（改完重新安装或让 DSH 重新组合；不要用文本编辑器手改 profile 的 package.json）：

```yaml
- insert:
    - id: wakefile
      name: wakefile
      config:
        identity: nova          # slug 或路径；也可用 identityDir 直接指定
        # identityDir: C:\Users\你\.wakefile\identities\nova
        # identitiesDir: ...
        # stateDir: ...
        # identityByWorkspace:   # 可选：按 DSH 工作区目录绑定身份；未命中的工作区不注入
        #   "C:\\work\\alpha": alpha
        #   "C:\\work\\beta": beta
```

行为边界：

- `startup`：新建会话在创建完成前无条件注入 identity wake（v0.1.1 起的行为）。
- `resume` / `clear` / `compact` 生命周期身份保持（v0.2.0）：
  - 先按与 `startup` 相同的方式解析身份（含 `identityByWorkspace` 工作区映射，未命中的工作区静默跳过、不回退）；`workingDirectory.ensure` 失败等只 warn 并跳过。
  - 注入前用 `agent.session.deriveMessages()` 检查当前 model-visible surface：已有 `source.kind === 'wakefile'` 且 uid 与本次解析身份相同的 wake → 不注入、不重新生成、不写会话锁；存在别的身份的 wake、或会话锁指向别的身份 → warn 并跳过；可见消息里没有 identity wake → 才重建 wake 并 `agent.inject()`。
  - 缺失或抛错的 `deriveMessages()` 视为「无法判断」，非 `startup` 保守跳过（warn），不冒险制造重复；`startup` 不依赖它，行为不变。
  - 说明：当前 DSH 只发射 `startup` / `resume` 两种 `agent/created` source；`clear` / `compact` source 属预留（联合类型里有，但尚无发射点），适配器已支持并有单测。
- DSH 原生压缩（v0.2.0）：DSH 自己的手动/自动压缩不重建 agent、不触发 `agent/created`，所以适配器另监听 `session/event` 的 `compaction/end`（不是 `agent/created`）。仅在 `compaction/end` 不带 `error`（成功、post-commit、替换后的 surface 已生效）时处理：按 session 找到创建时登记的 live agent，用登记时的 `effectiveConfig`；若压缩后可见消息里仍有同 uid wake → 不注入；若 wake 被压掉 → 重建同一身份 wake 并 `agent.inject()`。未登记的 session、失败压缩、其他事件、已 `agent/disposed` 的 agent 都忽略。`agent/disposed` / `session/disposed` 会清掉内存登记。（若 profile 由 billion-context 接管压缩，DSH 原生 `/compact` 会被它关闭，见下节；此时不触发本路径。）
- 同一 agent 的压缩重注有 per-entry 并发保护：一次构建/注入进行中时再来 `compaction/end` 先跳过，结束（含失败）后清标志，因此不会因重复/并发事件注入两针；若观测到压缩后的历史已经不再保留旧 wake，后续再次成功压缩可在下一轮补注。
- wake 头部带中英文「身份优先级」声明：若其他已注入记忆或工作区说明里的名字/角色与本会话身份冲突，以 wake 为准。实测 meow-memory 的旧长期记忆会在首轮覆盖注入身份，所以这条声明是必需的。
- 身份选择顺序：`identityDir` → `identity` → `identitiesDir` 下唯一的身份；有多个身份时必须配置 `identity`。
- `identityByWorkspace` 存在时优先按当前 DSH 工作区目录选身份（从 `workingDirectory.ensure(agent)` 取得，长路径前缀优先）；未命中的工作区跳过、不注入，也不会回退到 `identity`。
- 会话首次注入会写入状态目录的会话锁；同一会话不能跨身份切换。
- `wake.json` 的 `include` 含 `provider` 时会按配置召回，失败遵循 `on_error` 降级并记录 warning。
- 身份缺失、锁冲突、注入失败、压缩重注失败、可见消息不可读只打印 `[wakefile]` warning 并跳过，不阻塞 DSH 创建会话，也不向 `session/event` 外抛错。

##### 与 billion-context 共存（v1.2.1 自动适配）

当 profile 由 `billion-context`（bili）接管上下文压缩时，它的 bundle 会关闭 DSH 原生 `compaction-basic` 自动压缩与 `command-compact`（`/compact`）；压缩由 bili 在出站请求上完成，只改发给模型的内容，不改 DSH 会话文件。因此：

- 上节的 `compaction/end` 补注不会触发；此时靠 bili 的保护配置让 wake 永不被折叠。
- **v1.2.1 起无需手动改**：DSH 启动 Wakefile 适配器时，若发现 `~/.config/billion-context/billion-context.json`，会把 `<!-- wakefile:`（并保留兼容旧 wake 的 `<!-- agent-identity:`）并入 `compress.protectedUserPatterns`；其它字段原样保留，原文件先备份为 `<config>.bak-wakefile-<时间>`，写完后带 2 秒超时 POST `http://127.0.0.1:<port>/__bili/config/reload`（端口取 `~/.local/state/billion-context/port-zone.json` 的 `lanes.dsh`，读不到用 18787）。任一步失败只告警，不阻塞 DSH。不想自动改可设 `WAKEFILE_BILI_ADAPTER=off`。
- 也可手动改（Windows 路径 `C:\Users\<你>\.config\billion-context\billion-context.json`）：

```json
{
  "compress": {
    "protectedUserPatterns": ["<!-- wakefile:"]
  }
}
```

  然后热重载 bili 配置，例如 `POST http://127.0.0.1:18787/__bili/config/reload`（端口按 `~/.local/state/billion-context/port-zone.json`；本机 dsh 车道是 18787），或下一次启动时生效。wake 头部固定带 `<!-- wakefile: <uid> -->`，bili 会把命中的用户消息标为 PROTECTED、不参与折叠。
- 2026-12-16 实测（bili 0.1.219）：配置后在新 alpha 会话里调用 `compress` 折叠早期消息为 b1；原 wake `m00001`（689 token）在 `acp_status` 中仍为 PROTECTED、不在 b1 内；压缩后的回答仍是「我是远（alpha），example 工程的项目总监」。v1.2.1 的自动适配器有单元测试覆盖合并/幂等/坏 JSON 不写；**新 `<!-- wakefile:` 标记的真实压缩端到端尚未单独复测**。没有 bili 时走 DSH 原生 `compaction/end`（单测覆盖，无 bili 真机未单独测）。

---

#### 三个示例（共用同一角色 Nova，仅增量文件）

| 目录 | 多了什么 | 证明什么 |
| --- | --- | --- |
| [`examples/01-persona-only/`](examples/01-persona-only/) | 无 provider | 纯 persona + handoff 即可唤醒 |
| [`examples/02-local-jsonl/`](examples/02-local-jsonl/) | `providers.json` + `memory/local-memory.jsonl` | 内置 local JSONL 记忆可召回、可 `remember` 追加写入 |
| [`examples/03-agent-memory-mcp/`](examples/03-agent-memory-mcp/) | MCP provider 配置（`memory_search` 召回 + `memory_remember` 写入） | 换后端不改身份、不丢人格；需先安装后可真连 |

三个目录的 `identity.json`（含 `uid`）、`persona/`、`handoff.md` **完全相同**；只是记忆后端逐级升级。`02` 与 `03` 带 `wake.json`（`session_start` 包含 `provider`）；`01` 没有 `providers.json` 和 `wake.json`，只注入 persona + handoff。
`02` 开箱即跑（`local` 是内置演示级后端：追加 JSONL + 大小写不敏感子串召回，**没有**向量检索/衰减/并发或多进程写锁）。`03` 是真实 MCP 路径：需先安装 `agent-memory-mcp`（`pip install agent-memory-mcp`，或临时副本里把 `command` 指向 Python 并用 `-m agent_memory_mcp` + `PYTHONPATH`）；配置里的 env 值只允许字面量或 `${IDENTITY_DIR}`，不能引用宿主环境变量。

---

#### 核心文件表

| 文件 | 作用 | 谁负责 |
| --- | --- | --- |
| `src/cli.ts` | 入口 + 命令分发 | T1（冻结） |
| `src/identity.ts` / `src/persona.ts` / `src/wake.ts` | 身份 / 人格 / 提示词 | T1 |
| `src/session.ts` | 会话锁 | T1 |
| `src/provider/` | provider 契约 + local / mcp | T2 |
| `src/commands/remember.ts` | `remember` 子命令：写当前唯一生效的 provider（v0.2.1） | T2 |
| `src/export.ts` | 导出：目录包 + manifest + 白名单 | T3 |
| `src/import.ts` | 导入：校验 + 原子复制 + 强制不可信 | T3 |
| `src/commands/{export,import,trust}.ts` | CLI 子命令 | T3 |
| `src/commands/{init,wake,recall}.ts` | CLI 子命令 | T1/T2 |
| `src/persona-pack.ts` / `src/commands/persona.ts` | 人格包：读取/校验/预览（default + persona-packs） | v0.4.0 P4-D2 |
| `src/choice.ts` / `src/session.ts` / `src/wake.ts` | 人格包选择：pending / lock 的 `persona_pack`、多包校验、`--persona-pack` 真实渲染、锁后保持 | v0.4.0 P4-D3a |
| `src/version.ts` | 版本单一来源：读 `package.json`（`--version` 与 MCP clientInfo 共用） | v0.2.1 |
| `src/dsh/index.ts` / `dsh/cordis.patch.yml` | DSH host 适配器：生命周期 wake 注入（startup；resume/clear/compact 去重保持；真实 `/compact` 经 `compaction/end` 补注） | v0.2.0 |
| `test/*.test.ts` | 安全与往返测试 | T1/T2/T3 |
| `examples/` | 三个可运行示例 | T3 |

##### 身份目录结构

```
identities/<id>/
├─ identity.json      # 必需：uid（UUIDv7）、id、name、description…
├─ persona/*.md       # 人格（预算内拼接）
├─ persona-packs/<slug>/pack.json + *.md  # 命名人格包（v0.4.0 D2；可选，default 为老 persona 保留）
├─ handoff.md         # 交接
├─ wake.json          # wake 配置
├─ providers.json     # 记忆后端 + trusted
├─ definition-history.jsonl  # 身份定义的版本历史（可选；当前定义在 identity.json.definition）
└─ memory/            # 后端数据（永不导出）
```

---

#### Non-goals（v0.1.1 不做）

> 本节是 v0.1.1 的旧版留档。v0.2.0 已接管 `resume` / `clear` / `compact` 生命周期身份保持与真实 `/compact` 的 wake 补注，见上文「DSH 宿主适配器」；`clear` / `compact` 作为 `agent/created` source 目前仍属 DSH 预留。

- 不做 zip 打包（导出是目录包）；不做 provider 侧 export。
- 不做 DSH 管理界面、身份切换 UI、`resume`/`clear`/`compact` 注入；v0.1.1 只做新建会话的 Host wake 注入。
- 不做 `skills/` 加载或执行；不做 `memory.scope` / 多租户 / 权限 / 加密 / DID / 签名。
- 不做向量检索、反思、衰减、卷宗；不做 fork/branch、历史导入、定时任务、网络服务。
- 不为过审引入任何运行时第三方依赖（`node:` 内置模块 + TypeScript 即可）。

---

#### 新会话身份选择（v0.3.0 / P3-alpha 数据层）

从 v0.3.0 起，DSH 适配器新增配置 `newSessionSelector`（默认 `true`）：`startup` 新会话不再在创建时急切注入 wake，而是把选择权交给「首条消息的 turn=1 / step=1」。`newSessionSelector: false` 恢复 v0.2.1 的启动注入行为，作为回滚开关。

选择优先级：**显式身份（或显式 `none`）> 工作区映射（`identityByWorkspace`）> 不注入**。

- `pending`（随本条消息生效的预选）：`stateDir/pending/<sha256(sessionId)>.json`，schema 1，字段 `session_id` / `mode: "identity" | "none"` / `identity_id` / `anchor_id` / `selected_at`，D3a 加可选 `persona_pack`（非 default 才写盘；缺省/空/`"default"` 读为 `default`）。只由 Host 或 CLI 写入，不写 DSH session event。选择「工作区默认」= 删除 pending。显式 `none` 在首条前也保存，压过工作区映射。
- `SessionLock`（发送后才锁定）：保留 v0.2.1 字段并新增 `mode` / `anchor_id` / `source: "explicit" | "workspace" | "legacy"`，D3a 加可选 `persona_pack`（default 省略；空串由校验报 invalid，非字符串视为坏锁）。旧文件缺字段按 `mode:"identity"`、`source:"legacy"`、`anchor_id:null`、`persona_pack:"default"` 读取。`mode:"none"` 的会话在 `resume`/`clear`/`compact` 与后续消息中都不再注入。同会话同选择重复调用幂等、不重写文件；不同选择（含换人格包）报 `SESSION_IDENTITY_LOCKED`。
- `anchor_id`（接续旧会话）：传旧 DSH session id，Host 从旧会话锁解析身份，只继承旧身份并记录 `anchor_id`。旧会话锁不被修改。D3a：新会话未显式给 `persona_pack` 时继承 anchor lock 的包（旧锁 = default）；显式给包则用显式值（同身份可换包开新会话）。
- `persona_pack`（D3a）：`validateChoice` / `getSessionChoiceState` / `listChoiceIdentities` 都带上规范化包 slug；`ValidatedIdentityChoice.personaPack` 与 `personaDigest`（= sha256(该包文本)）来自 `loadPersonaPack`。包不存在/损坏报 `IDENTITY_INVALID` / `SCHEMA_INVALID`，message 含包名；坏 pending 返回 invalid 状态，不回落 default。`listChoiceIdentities` 对每个有效身份带 `persona_packs: [{slug,name,description,isDefault}]`（读取失败的身份按 invalid 列出，不拖死其他身份）。`runWake` 的 `personaPack` 是真实选项：按包渲染、算 digest、写锁；已锁会话重建（`buildWakeForAgent` 的 resume/compaction 路径）沿用锁里的包，不回落 default。
- 首条消息的 pre-step 通过 `agent/pre-step` waterfall 替换 `messages`，把 wake 放在用户消息之前；只有该 session 的 turn=1/step=1 处理，之后不再动作。发送前可反复覆盖 pending；发送后才写锁。
- 无效选择（身份被删、锁失效、pending 损坏、工作区映射失效）：返回 `{ kind: "reject" }` 拒绝该 step，不注入 wake、不写锁、不静默回落工作区；因为 DSH 的 reject 分支不携带文本，用户可见的红色错误态由 P3-beta Client 调用 Host 同一校验函数（`validateChoice` / `getSessionChoiceState`）展示。I/O 临时错误与「不存在」区分：可重试的报 `STATE_IO_ERROR`，待重试而非当作已删除。

错误码：`IDENTITY_NOT_FOUND`、`IDENTITY_INVALID`、`ANCHOR_UNAVAILABLE`、`ANCHOR_IDENTITY_MISSING`、`ANCHOR_IDENTITY_CONFLICT`、`PENDING_INVALID`、`STATE_IO_ERROR`（以及既有的 `SESSION_IDENTITY_LOCKED` 等）。

CLI：

```bash
node dist/src/cli.js choice state <session-id> [--workspace <identity-id>]   # 预检状态（none/workspace/pending/locked/invalid）
node dist/src/cli.js choice pending <session-id>                              # 读取该会话的 pending 选择记录
node dist/src/cli.js choice identities                                        # 列出身份及 valid/error
node dist/src/cli.js choice anchors [--limit <n>]                             # 可作为 --anchor 的近期已绑定会话（ok/stale）
node dist/src/cli.js choice set <session-id> identity <identity-id> [--anchor <old-session-id>] [--persona-pack <slug>]
node dist/src/cli.js choice set <session-id> none                             # 写 pending
node dist/src/cli.js choice clear <session-id>                                # 删 pending（回到工作区默认）
node dist/src/cli.js wake --anchor <old-session-id> --session <new-session-id> [--dry-run] [--persona-pack <slug>]
```

D3a 的 `choice` / `wake` / DSH RPC 变化（D3b UI 接入点）：

- `choice set ... identity ... [--persona-pack <slug>]`：不带包 = default（带 `--anchor` 时继承 anchor 锁的包）；`none` 不能带包。`choice state <sid> --json` 的 locked / pending / workspace / none 状态都带 `persona_pack`；`choice identities --json` 每项带 `persona_packs`。
- `wake <id|path> --session <sid> [--persona-pack <slug>]`：非 dry-run 允许 `--persona-pack`（原先仅 dry-run）；正常写锁时非 default 包写入 `persona_pack`。CLI 在未显式给包且该 session 有同一身份的 pending 时按 pending 的包生效（等同 Host 选择器）；显式 `--persona-pack` 优先。
- DSH Host RPC：`state` 的 `selection.personaPack`（string，缺省 `"default"`）来自有效选择（locked/pending/workspace），`identities.items[]` 带 `persona_packs`；`select` 的 `choice` 接受可选 `personaPack`（字符串；缺省/null = 不指定，旧 `{mode:"identity",identityId,anchorId}` 负载不变），传 `validateChoice` → pending → 预绑定 wake。`createIdentity` 的新身份仍是 default。错误形状不变 `{ok:false,error}`，消息不带路径。

Host 可复用的纯 API 在 `src/choice.ts`：`validateChoice`、`validatePendingChoice`、`writePendingChoice`、`getSessionChoiceState`、`listChoiceIdentities`、`listRecentAnchors`、`bindValidatedChoice` 等；状态目录默认 `stateDir`（CLI `--state-dir`，适配器配置同名字段）。

##### P3-beta：身份选择界面与 Host RPC（v0.3.1）

**Client 加载方式。** 包 `package.json` 的 `dsh.client` 声明一个 `web` 平台客户端模块（`exports["./client"] → ./client/client.js`，`immediately: true`，包级模块图边 `@deepseek-ai/dsh-client-ui-conversation` 与 `@deepseek-ai/dsh-client-connection`）。`client/client.js` 是单文件 CJS bundle：经 `window.__ModuleLoader__.load({ id: 'wakefile-core', factory(require) { ... } })` 注册，只 `require('react')`（`react-dom` 可选，用来 `createPortal` 到 `document.body`，不可用时内联渲染），不依赖任何 DSH 内部包；模块自身 `inject: ['slots', 'connection']`，在 `conversation.hero.options` 槽位（id `wakefile.picker`，order 100，label `身份`）注册选择器。会话锁定后 hero 首屏选择器只以只读态显示；已锁会话改由常驻头部的 `人格 <当前包>` 切换器（P4-D3.1）换包，不能换身份。

**RPC 通道。** Host 在 `src/dsh/index.ts` 里 `ctx.inject(['connection', 'webServer'], ...)` 后调用 `mountIdentityRpc`，在 Connection RPC 注册通道 `/wakefile`；Client 以 `connection.rpc.call('/wakefile', endpoint, payload, signal)` 调用。通道有四个 endpoint，payload 与返回都是 JSON 对象，返回统一为 `{ ok: true, value } | { ok: false, error: { code, message, details: { field, retryable, ... } } }`：

| endpoint | 请求 payload | 成功返回 `value` | 说明 |
| --- | --- | --- | --- |
| `state` | `{ sessionId }` | `ClientState` | 预检状态：`selectable`、`selection`（`source: locked / pending / workspace / none / invalid`，当前 `mode`、`identityId`、`identityName`、`anchorId`、`anchorStatus`、`lockSource`、`locked`、`boundAt`、`selectedAt`、`error`）、工作区默认 `workspace`、`identities { items, invalid }`、`anchors`（`ok` / `stale`） |
| `select` | `{ sessionId, choice }` | `ClientState` | `choice` 形如 `{ mode: 'identity', identityId, anchorId? }`、`{ mode: 'none' }` 或 `{ mode: 'workspace' }`（回到工作区默认 = 删 pending）。已锁定会话报 `SESSION_IDENTITY_LOCKED`；无效选择由 `validateChoice` 拒绝且不写任何东西，旧的有效 pending 保留 |
| `createIdentity` | `{ sessionId, name, slug?, bio?, definition? }` | `ClientState`（多带 `createdIdentityId`） | 最小档案：`name` 必填，`slug` 留空则由 ASCII 名字派生（派生不出时需显式 `slug`），创建后立刻作为本次会话的 pending 身份选中；会话已锁定时拒绝。`definition` 可选，非空时原样保存并写入 `definition-history.jsonl` 版本 1，空白/省略则不写定义键与历史 |
| `setDefinition` | `{ sessionId, identityId, definition, expectVersion, reason? }` | `ClientDefinition`：`{ identityId, definition, version, updatedAt, author, overSoftLimit, warning }` | 编辑已有身份的身份定义：`author` 固定为 `user`，走 D1a 共享 `setDefinition`（`expectVersion` 不符报 `DEFINITION_VERSION_CONFLICT`，不写任何文件）；`definition` 必须为字符串，空白串等同清空（版本 +1）；超过 800 码点不拒绝，返回 `overSoftLimit: true` 与 `warning`，Client 追加到保存成功提示里；`reason` 原样入历史记录。成功只写文件，不改变会话 pending/锁定选择 |

Host 从不信任 Client 传来的路径或工作区：工作区默认由 Host 自己从会话解析，身份与锚点只来自 `identitiesDir` / `stateDir` 内的记录。`state` 返回的 `ClientIdentity` 每项新增 `definition`（当前全文，空定义 `""`）、`definitionVersion`（当前版本，无定义/无历史为 0）和 `definitionError`（定义或历史损坏/读不出时 `{ code, message }`，否则 `null`；行仍可选择，编辑器显示错误并禁用保存）。错误码沿用 alpha：`IDENTITY_NOT_FOUND`、`IDENTITY_INVALID`、`ANCHOR_UNAVAILABLE`、`ANCHOR_IDENTITY_MISSING`、`ANCHOR_IDENTITY_CONFLICT`、`PENDING_INVALID`、`STATE_IO_ERROR`、`SESSION_IDENTITY_LOCKED`，以及入参校验失败的 `INVALID_ARGS`；D1b 还透传 `DEFINITION_VERSION_CONFLICT`、`DEFINITION_INVALID`、`IDENTITY_MISSING`。Client 可见的 `error.message` 经 Host 清洗，不内嵌文件系统路径（`IDENTITY_MISSING` / `DEFINITION_INVALID` 用固定中文提示；`STATE_IO_ERROR` 仅在原文像路径时替换）；可重试的 I/O 错误 `retryable: true`，Client 展示可重试提示而不是当作已删除。`anchor_id` 只保存对旧会话的引用，不复制旧聊天记录；按锚点过滤记忆需 provider 另行支持。

**D1b Client 行为。** 新建身份表单多一个可选的多行「身份定义」输入框（原样提交，空/纯空白不进 payload；保存失败保留草稿）。列表每行有一个独立的 `aria-label="编辑身份定义：<显示名>"` 按钮，旁边仍是原来的选择按钮，点编辑不会选中该身份。编辑视图预填当前正文与版本；保存发 `{ sessionId, identityId, definition, expectVersion, reason: "client 编辑身份定义" }`，成功后回到列表并显示 `已保存「<名字>」的身份定义（vN）`（有软上限 warning 时追加），缓存同步更新，再打开是该新版本。保存中按钮与输入框禁用、单飞防重复提交。`DEFINITION_VERSION_CONFLICT` 时保留用户未保存草稿并提示「定义已在别处改过，请关闭后重开当前表单」，同时在后台静默重取 `state`，下次打开从服务器较新版本起步；其他错误只设提示、不重取。定义历史读不出的身份在编辑器里显示错误、保存按钮禁用、不发 `setDefinition`（同列表其他身份不受影响）。验收单测：`dist/test/p3-rpc.test.js`（D1b 组）与 `dist/test/p3-client-definition.test.js`（新建/编辑/清空/软上限/冲突/损坏/单飞/非冲突错误共 11 例）。

**D3b Client 行为（人格包选择）。** 身份菜单保留原有身份列表、`新建身份…`、`不启用`、`接续旧对话…` 全部入口，并在身份列表之后新增一行「人格包」：显示当前有效身份当前包的显示名（`default` 显示「默认人格」，自定义包显示 `name`/slug）。点开进入同一 popover 的栈内子视图（同接续旧对话：顶部返回箭头回主菜单，不新开弹窗），列出该身份 `persona_packs` 的 `default` + 自定义包（default 在前、自定义包保持 Host 顺序），每项是 `role="menuitemradio"` 的原生按钮（可聚焦、Enter/空格选择），当前项 `aria-checked="true"` 并打勾，显示 name、description 与默认 tag。点击某项发 `select`：`choice = { mode: "identity", identityId, personaPack: slug }`，workspace 默认/未显式选身份时用 state 里有效的 `workspace.identityId` 显式提交；pending 且带 `anchorId` 时一并提交。成功沿用原有 `applyNewState`（关弹窗、`aria-live` 播报「已选择人格包：…」）；失败保留弹窗、恢复选择前 Host 状态（后台静默重取 `state`，不显示假选中）、显示 `role="alert"` 可读错误，并保留「重新读取/重试」按钮重新提交同一次选择。`不启用`（none）不显示人格包入口，也不会借用工作区默认身份的包；若 `persona_packs` 为空入口禁用并提示「此身份没有可用的人格包」；身份无效/不可解析时入口禁用并提示「当前身份不可用，无法选择人格包」。Hero chip 沿用「身份 <name>」；仅当当前包非 `default`（含 anchor 继承/显式选择）时在身份名后追加 ` · 人格 <name>`（`与工作区默认不同` 提示不受影响）；锁定后 hero 首屏入口消失，换包改由 P4-D3.1 常驻头部切换器提供；选择器 view 为 `persona` 或 `anchor` 等子视图时按 Esc 先回主菜单，主菜单按 Esc 仍关闭弹窗。选包 RPC 的 `persona|人格包` 类错误在 UI 显示为「人格包不可用」并保留 Host 的具体原因。验收单测：`dist/test/p3-client-persona.test.js`（辅助函数 7 例 + Client 渲染/交互 13 例：workspace/anchor/none/locked/empty/invalid、default 在前、选中 payload 与回显、切回 default、失败恢复与重试、Esc 层级）。

**版本说明。** 当时包版本为 `0.4.1`（0.3.1 为用户 2026-12-16 定的 P3 版本）；当前版本以 `package.json` 为准（现为 `1.2.1`）。以上 P3-beta 行为以单测（`dist/test/p3-choice.test.js`、`p3-adapter-selector.test.js`、`p3-rpc.test.js`、`p3-client.test.js`）为验收依据。2026-12-16 05:45–05:49 在真实 DSH（Windows）里观察到（Host `21e8ecb` 经插件 disable→enable 热重载、未杀进程重启）：新会话头部显示「身份 远」；显式选「青岚」后首条回复自称青岚、会话记录里有 `# Wake — 青岚`、锁定 `source: explicit`；不选时走工作区默认（远）并写 `source: workspace`；选「不启用」时记录里没有 `# Wake —`、锁为 `mode: none`（别的记忆插件仍可能注入长期记忆，所以回复未必忘记身份）；「接续旧对话」能继承身份并把 `anchor_id` 写进锁；伪造损坏的 pending 选择会显示红色「选择记录损坏」横幅，重选后恢复。注意：热重载前已存在的空白会话没有注册 selector 状态，必须新建会话才走 P3 首轮注入；正常退出重启后都是新 Agent，不受影响。**以上热重载观察只算过程证据，不等于 0.3.1 最终验收**；用户 2026-12-16 要求：完全退出重启后逐个场景在真机手工演示，再让子代理扮演用户验收找 bug——通过之前不宣称 0.3.1 验收完成。

##### P4-D3.1：已锁会话切换人格包（2026-12-16）

- 已锁定 identity 的会话可以在不换身份、不换 uid、不改 `anchor_id` 的前提下换人格包。`switchPersonaPackValidated`（`src/choice.ts`）先校验锁与目标包，再只更新 `persona_pack`、`persona_digest` 并在 `persona_switches` 追加 `{seq, from, to, at, by}`；重选当前包幂等；未知/坏包/身份被替换均报错且零写入；`mode:none` 与无锁会话拒绝。
- CLI：`node dist/src/cli.js choice pack <session-id> <slug> [--by <source>]`；`by` 默认 `cli`。
- DSH Host RPC `/wakefile` 新增 `switchPersona` `{ sessionId, personaPack }`，成功返回刷新后的 `ClientState`（`selection.personaSwitches`）；错误沿用 `{ok:false,error}`。`state` 的 `selection` 也带 `personaSwitches`。
- pre-step：已锁会话若最近一次切换尚未出现在可见消息里，就在下一轮前置注入一次带切换声明的 wake（正文/头部含 `<!-- wakefile: <uid> -->`，沿用 bili `protectedUserPatterns` 保护）；同一 `seq` 只注一次；重放/重复调用幂等。
- Client：新增常驻槽位 `conversation.session.header.utilities`（id `wakefile.pack-switcher`）的「人格 <当前包>」按钮；打开面板列出当前身份的 default + 自定义包，点选调用 `switchPersona`，切换中禁用、失败在面板内显示可读错误、成功后状态即时刷新；未锁定/非 identity 会话不渲染。Hero 选择器逻辑保持不变，仅首条消息前可用。
- 单测：`p4-d3a.test.ts` 新增 D3.1 核心切换与 RPC 用例；`p3-rpc.test.ts` 端点表加入 `switchPersona`；三套 client 夹具按槽位名捕获组件。全量 `356 tests = 352 pass / 4 skip / 0 fail`。

---

##### P4-D3.2：身份 / 人格入口拆开 + 人格包管理（v0.4.1，2026-12-16）

- **两个独立入口**：新会话头部的「身份」chip 只管身份 / 不启用 / 接续旧对话 / 新建身份，不再带「· 人格 xxx」后缀，菜单里也没有「人格包」行；旁边新增独立的「人格」chip（显示「人格 <包名>」，默认显示「默认人格」）。选择「不启用」、身份无效或发送中时人格 chip 置灰并给出原因；会话锁定后不再显示人格 chip，头部只剩只读的「身份 <名>」加 D3.1 的人格切换按钮。
- **人格菜单**：说明「说话方式，随时可换，不改身份与记忆」；底部「管理人格包…」进入列表（默认包只读，自定义包有「编辑」，另有「＋ 新建人格包…」），再进入表单（slug / 名称 / 描述 / 若干积木块：文件名 + 内容，可上移 / 下移 / 删除 / 添加；显示字符数与预算）。保存失败时所有输入保留并显示错误；Esc 逐级返回。
- **输入限制**：`name` 最长 120 字，`description` 最长 500 字，积木最多 32 块；slug 为 `[a-z0-9][a-z0-9-]{0,47}`，`default` 为保留名。
- **新增 Host RPC**（channel `/wakefile`，共 9 个端点）：`listPersonaPacks {sessionId, identityId}`、`getPersonaPack {sessionId, identityId, personaPack}`、`createPersonaPack` / `updatePersonaPack {sessionId, identityId, slug, name, description, blocks:[{file,text}]}`。写入成功返回 `{pack, list, state}`，Client 用它刷新列表与身份状态。`default` 包只读，更新不存在的包 / 创建已存在的包 / 非法文件名均返回结构化错误；写入只发生在 Host，Client 不碰文件。
- 版本 `0.4.1`；单测见 `test/p4-d32-pack-write.test.ts` 与 `test/p3-client-persona.test.ts`（含 `d32 client` 用例）。尚未做真机手工演示。

##### P4-D3.3：接续旧对话列表（v0.4.2，2026-12-16）

- **列表**：身份菜单 → 「接续旧对话」按身份分组（组标题 = 身份名 + 条数，组内按最近活动倒序；身份已删除的进「身份不可用」组）。行显示 Host 会话标题（读不到则退回短 ID）、最近活动时间、「已归档」标记，以及「原身份：<名> · 由 <B 标题/短 ID> 接续」（一条旧对话被多个新会话接续时全部列出，已归档的接续会话不列）。
- **默认过滤**：隐藏已归档与不可用（原身份已删除 / 被替换）的行；勾选「含已归档 / 不可用」后全部显示，不可用行显示原因且不可选。
- **搜索**：标题子串（不区分大小写）、会话 ID 前缀（≥4 位）或完整 ID；按字面匹配，不当正则。非空搜索会自动跨已归档 / 不可用行（设计决定：搜索就是为了找旧的）。无结果显示「没有匹配的旧对话」。
- **归档 / 撤销**：每行「…」菜单提供「复制会话 ID」「归档 / 撤销归档」；成功后出现「撤销」toast。归档走 DSH `workspaceController.archiveSession / unarchiveSession`，只作用于该旧会话，不改任何身份锁与身份文件；不提供「恢复旧聊天」。
- **新增 Host RPC**（共 11 个端点）：`archiveAnchor` / `unarchiveAnchor {sessionId, anchorId}`，成功返回刷新后的 state；`anchorId` 必须在当前锁集合内且不能是本会话，错误码 `INVALID_ARGS` / `ANCHOR_UNAVAILABLE` / `ARCHIVE_UNAVAILABLE`（宿主无归档服务）/ `ARCHIVE_FAILED`。`state.anchors[]` 新增 `archived`（true/false/**null=未知**）、`lastActive`、`successors[]`，并新增 `state.anchorHost {archiveSupported, archiveKnown, warnings}`。
- **Host 读取与降级**（`src/dsh/host-sessions.ts`）：标题读 `sessionQuery.readTitleSnapshots`，活动时间读标题更新时间 / `listSessions().header.createdAt`，归档集合读 `workspaceController.follow()` 首帧 baseline；每次调用都带 AbortSignal 与 2.5 秒超时。任一服务缺失或失败时 state 照常返回：标题为空、`archived = null`（**不当作未归档，也不当作已归档**）、活动时间回退到绑定时间，警告只含服务名与简短原因，不含路径或聊天内容。
- 版本 `0.4.2`；单测见 `test/p4-d33-anchor-list.test.ts`。尚未做真机手工演示。

##### P4-D3.4：人格包管理补齐 + 接续旧对话浓缩主干 + 新会话即时候选（v0.4.3，2026-12-17）

- **人格包用途备注与删除**：表单中的「用途备注」（`description`，可选）说明这类对话做什么用、什么场景用。新建人格包时可不填 slug，Host 从名称派生 ASCII slug，中文/空结果走随机短后缀兜底（`pack-<hex>`），冲突自动加 `-2` 等后缀，且永不生成 `default`；更新仍必须给 slug。自定义人格包可删除：列表显示危险操作，点击后需二次确认（取消保留、确认后调 `deletePersonaPack` 并刷新 list/state）；`default`、非法 slug、不存在的包、symlink、仍被引用中的包均拒绝删除。**引用按身份隔离**：包 slug 是每个身份各自的命名空间，只有绑定到自身份（锁/待生效记录的 `identity_id` 或 `identity_uid` 与本身份一致）且 `persona_pack` 等于该 slug 的引用会阻止编辑/删除；别的身份同名包（如青岚的 `concise`）的引用不会挡住远的 `concise`。不带任何身份绑定的旧记录/手写记录仍保守计入（fail closed）。
- **接续旧对话**：Host 在读取锚点时确定性提取「浓缩主干」`gist`（首条真实用户输入 + 最后助手文本，跳过 wakefile 注入/系统轮；≤100 字符），列表行显示 gist 并支持按 gist 子串搜索；点击行先进入详情，详情显示 gist 与最多 4 条截断摘录（≤220 字符/条，首条 + 最近用户输入 + 最后助手文本）。必须勾选「接续这条对话（继承「<名>」的身份）」后「保存并接续」才提交，不再点一下行就直接选中。新增 RPC `anchorDetail {sessionId, anchorId}`，与 archive 同一套校验（校验失败不凭空猜）。
- **新会话即时候选**：Client 用内存 catalog 缓存最近一次 `state` 的身份/人格摘要，键为 Host 返回的 `state.workspace.path` 加工作区 `sessionIds` 归属校验；新建 alpha 会话在初次 `state` RPC 返回前即先用该工作区默认态渲染身份/人格选项，RPC 返回后再用权威 state 覆盖。路径只作本地内存缓存键，不放进任何 RPC 参数；未知会话、工作区或缓存过期均不会借用别人的数据。Host 的 `ClientWorkspaceDefault` 新增 `path` 字段；`state.workspace.path` 是唯一路径来源。
- **RPC 端点**（`/wakefile`，共 13 个）：在 v0.4.2 的 11 个之上新增 `deletePersonaPack`、`anchorDetail`。`state.anchors[]` 新增 `gist`；Host 无会话服务时 gist 为 `null` 而不是空串。Client 不发送路径/工作目录，工作区路径只来自 Host 的 state。
- 版本 `0.4.3`；测试 `npm test`：**404 tests = 400 pass / 4 skip / 0 fail**（4 skip 为 Windows 符号链接权限受限的既有用例）。新增用例见 `test/p4-d32-pack-write.test.ts`、`test/p4-d33-anchor-list.test.ts`、`test/p3-client-persona.test.ts`；尚未做 v0.4.3 真机手工演示与独立验收。

##### P4-D4.4：全工作区入口 + 跨对话状态缓存 + 身份可删（v0.4.4，2026-12-17）

- **全工作区入口**：身份/人格入口不再要求 `identityByWorkspace` 有该工作区。映射只作「跟随工作区」默认；未映射工作区（如 `C:\work\unmapped`、默认工作区、新目录）也显示选择器，显式选身份/不启用即生效，不选直接发送则不注入。优先级仍是显式 > 工作区映射 > 不注入，DSH 本体无改动。
- **跨对话状态缓存**：Client 以 `sessionId` 为键缓存最近成功的 Host `state`（上限 50 条）；右上角身份、人格两个入口切换对话时先用缓存立即显示，后台再刷新。缓存只用于显示，写入仍由 Host 校验；刷新失败保留旧数据。
- **身份可删**：身份编辑里新增「删除身份…」；预览显示引用数量（已锁会话、待生效选择、外部记忆 provider、坏记录）并阻止误删；必须勾选知情确认才会删除。Host 删除前把整个身份目录（人格、人格包、定义历史、本地记忆）备份到 `state/trash/identities/<slug>-<时间>-<随机>/`，写 manifest；CLI `wakefile identity delete <slug> --yes [--force] [--detach-sessions]` 可把仍被引用时的阻塞原因打印出来，不删除 DSH 对话记录、不能越过外部 provider 或损坏引用。
  - **删除的事务性（P0-2）**：先建备份目录并原子写入 `manifest.json`，把将被解绑的引用复制进备份，再移走身份目录。同卷只做 `renameSync`；仅当错误码为 `EXDEV` 时才回退为 `cpSync` 复制（校验 `identity.json` 存在）后 `rmSync` 源目录。同卷 rename 被拒（`EPERM`/`EACCES` 等）直接失败，源身份保持完整、不半删；备份/复制失败时清理备份目录并抛原有错误。备份完成之后若删源失败，备份（及 manifest）绝不删除，抛 `STATE_IO_ERROR`，消息为「删除未完成：备份已保留，可用 identity restore <backupId> 恢复；请关闭占用后重试」，不再声称已回滚；此时尚未移除任何锁，解绑记录一并回滚。之后用 `identity restore <backupId>` 可从这个备份恢复（备份内留有 `delete-incomplete.json` 标记，允许 restore 接管上次删源残留的同一身份目录；若残留目录属于另一个 uid 仍拒绝覆盖）。
  - **显式解绑语义（P0-3）**：`--force` 只解除「待生效选择」（pending），不再解绑已锁会话；存在已锁会话时必须显式传 `--detach-sessions`（可同时解除 pending，是旧 force 语义的替代），否则即使 `force: true` 也以 `IDENTITY_IN_USE` 拒绝且锁原样保留，错误提示改用 `--detach-sessions` 或先恢复身份。外部 provider / 损坏引用仍一律不可越过。预览 JSON 新增 `canDetachSessions`（有可解绑的已锁会话且无硬阻塞时为 true）；`canForce` 语义改为「仅有待生效选择可被 force 解除」（存在已锁会话时为 false）。
  - **解绑留痕与恢复**：只有实际写了 `references/sessions/*.json` 备份的会话才会被解绑；每个被解绑的已锁会话在 `<stateDir>/detached/sessions/<sha256(session_id)>.json` 留下记录 `{schema:1, session_id, identity_id, identity_uid, backup_id, detached_at}`，`session_id` 取自原锁 JSON。记录在备份后、源删除前写入；写记录失败则不删任何锁也不删身份。`wakefile identity restore <备份目录或 backupId>` 恢复身份及被解绑的全部会话锁/待生效选择（目标已存在则拒绝；若目标位置是 `delete-incomplete` 残留的同一身份目录则接管），并清除已恢复会话中 `backup_id` 匹配的 detached 记录。
  - **单会话重新绑定**：`wakefile identity rebind <backupId> --session <sessionId> [--identities-dir <dir>] [--state-dir <dir>] [--json]`（导出函数 `rebindIdentitySession`）把备份 `references/sessions/` 中该 session 的锁恢复到活动锁目录。要求当前身份存在且 uid 与 `manifest.uid` 一致；目标锁已存在则报 `IDENTITY_RESTORE_CONFLICT` 不覆盖；成功恢复后清除对应的 detached 记录。返回 `{identityId, uid, sessionId, lockFile, detachedRecordRemoved}`。
  - **UI**：客户端仍不发送 `force`/`detachSessions`；删除引用提示改为说明备份后可 `identity restore` 恢复、需在命令行显式使用 `--detach-sessions`，不再引导普通用户照抄 `--force` 拆活锁。RPC `deleteIdentity` 透传可选的 `detachSessions`（仅类型/校验层，UI 不使用）；`IDENTITY_IN_USE` 的错误 details 同步透出 `canDetachSessions`。
  - **RPC**（`/wakefile`）：新增 `identityDeletePreview`、`deleteIdentity`；Client 不发送路径，删除回执里的 `backupId` 是目录名，不是绝对路径。读取 Host 服务 `sessionQuery`、`workspaceController` 只用于会话标题/归档状态，服务缺失时按既有降级策略处理。
  - **测试**：`npm test` 详见本次提交；`test/p4-v044-identity-delete.test.ts` 覆盖备份/恢复/引用阻塞/force(仅 pending)/detachSessions/rebind/confirm/外部 provider/坏引用 fail-closed，以及经 `fs` 方法注入模拟的同卷 rename 被拒与跨卷 cp 后删源失败场景。
- **DSH 版本适配**：兼容矩阵与升级检查点见 [COMPATIBILITY.md](https://github.com/airkate36/Wakefile/blob/main/COMPATIBILITY.md)。

##### P4-D4a：记忆蒸馏提议 — 数据层 + CLI（v0.4.5，2026-12-17）

定义可以由 AI 起草、人审阅后落地，但代码只做守门：

- **代码不蒸馏、AI 起草、人审阅、不自动接受**。本版没有任何自动归纳/起草（无 LLM）；身份 AI 自己从记忆里归纳出候选定义，用 `wakefile define suggest --author agent` 提交，必须由人显式 `accept` 才会写进 `identity.json`。`author` 只是自称标签（不伪造认证），`decided_by` 恒为 `user`。不做自动接受、不定时蒸馏、不写/改记忆库。
- **提案记录**：`identityDir/definition-proposals.jsonl`，一行一个 JSON `{id(uuidv7), at, author(user|agent), base_version, text, reason?, evidence[], status(open|accepted|rejected), decided_by(恒 user), decided_at?, note?, applied_version?, origin_session?}`。加载严格校验，坏行/坏字段报 `DEFINITION_INVALID`。身份目录里没有这个文件时行为与 v0.4.4 完全一致（wake 从不读它）。
- **证据**：`--evidence <json>` 或 `--evidence-file <path>`（`-` 读 stdin）给 JSON 数组 `{quote, ref?, source?, at?}`；每类至少要 **2 条不同 quote**，quote ≤ 400 码点。`local` provider：suggest 时逐条核实（`ref` 命中本地记忆记录 id，或 quote 子串命中记录文本；ref+quote 必须命中同一条记录），任一失败即 `DEFINITION_PROPOSAL_INVALID` 不建提案，全部命中才标 `verified:true`。**MCP 证据不核实**：MCP provider（或未配置 provider）下只如实记录并标 `verified:false`，不假装核实，审阅时请自己读 quote。
- **去重三态**：与当前定义同文 → `DEFINITION_PROPOSAL_DUPLICATE`；与另一个 open 提案同文 → `DEFINITION_PROPOSAL_DUPLICATE`（消息里给出现有 pid）；与 rejected 提案同文 → 放行并在 warnings 里提示 `DEFINITION_PROPOSAL_PREVIOUSLY_REJECTED`。
- **上限**：最多 20 条 open 提案（含已过期未处理的），满了报 `DEFINITION_PROPOSAL_INVALID`，先处理旧提案。
- **唯一写点 = accept**：`suggest` / `proposals` / `proposal` / `reject` 都不触碰 `identity.json` 与 `definition-history.jsonl`。`accept` 要求提案为 open 且当前定义版本 == `base_version`，然后调用既有 `setDefinition({author: 提案的 author, expectVersion: base_version, reason: "accepted proposal <pid>"（有 note 则加 ": <note>"）, text})` 得到 v+1，再把提案记为 accepted 并写 `applied_version`。版本不符（含已过期的 open 提案）报 `DEFINITION_VERSION_CONFLICT`，消息指向重新 `suggest`，不写任何文件。过期是读时推导：open 且 `base_version` ≠ 当前版本 → `expired: true`（不落盘）。**崩溃窗和解**：若定义已写（当前 == base_version+1、history 末条 reason 以 `accepted proposal <pid>` 开头且 text 相同）而记录仍 open，accept 只补写提案记录，不再追加版本。
- **CLI**（均支持 `--json`）：

```bash
wakefile define suggest <id|path> --author user|agent (--text <text> | --file <path> | --stdin) (--evidence <json> | --evidence-file <path>) [--reason <text>] [--session <sid>] [--json]
wakefile define proposals <id|path> [--all] [--json]      # 默认只列 open（含 expired 标记）；--all 含已决
wakefile define proposal <id|path> <pid> [--json]         # 文本：当前定义 vs 提议全文 + 证据（[verified]/[unverified]）+ 理由
wakefile define accept <id|path> <pid> [--note <text>] [--json]   # 唯一写点；--json 回执同 define set 的字段并带 proposal / reconciled
wakefile define reject <id|path> <pid> [--note <text>] [--json]
```

  `<pid>` 可给完整 id 或唯一前缀。`suggest --json` 回执 `{proposal, warnings}`；`proposals --json` 为 `{current_version, proposals}`；`proposal --json` 为 `{proposal, current_version, current_definition}`。新错误码：`DEFINITION_PROPOSAL_NOT_FOUND`、`DEFINITION_PROPOSAL_INVALID`、`DEFINITION_PROPOSAL_DUPLICATE`（过期复用 `DEFINITION_VERSION_CONFLICT`）。`proposals`/`proposal`/`reject` 对坏提案文件 fail-closed，报 `DEFINITION_INVALID`。

一条演示命令（隔离临时 home，不碰真实身份目录）：

```bash
export WAKEFILE_HOME=/tmp/ai-d4a-demo   # PowerShell: $env:WAKEFILE_HOME = "C:\tmp\ai-d4a-demo"
node dist/src/cli.js init nova
printf '{"schema":1,"providers":{"local":{"type":"local","data_dir":"memory"}}}' > "$WAKEFILE_HOME/identities/nova/providers.json"
node dist/src/cli.js remember nova "先查证，再下结论。"     # 记下一条，拿到 id
node dist/src/cli.js remember nova "回答简洁，直接给证据。"
EV='[{"quote":"先查证，再下结论。"},{"quote":"回答简洁，直接给证据。"}]'
node dist/src/cli.js define suggest nova --author agent --text "先查证，再下结论。回答简洁，直接给证据。" --evidence "$EV" --reason "归纳两条记忆"
node dist/src/cli.js define show nova          # 仍然空 / 版本不变（接受前零修改）
node dist/src/cli.js define proposals nova     # open 提案
node dist/src/cli.js define accept nova <pid> --note "用户已审阅"   # 人审阅后显式接受 → 版本 +1
node dist/src/cli.js wake nova --dry-run       # 出现 ## 身份定义
```

##### P4-D4b：待审提议 — Host RPC + Client 审阅（v0.6.0，2026-12-17）

D4a 的提议现在可以在 Client 里审阅并接受/拒绝。语义不变：代码不蒸馏、不自动接受，唯一写点仍是 accept；`author` 仍是自称标签。

- **Host RPC**（channel 同既有，均带 `sessionId`，`identityId` 由 Host 在身份目录内解析，不接受路径）：
  - `listDefinitionProposals {sessionId, identityId, all?}` → `{identityId, currentVersion, openCount, proposals[]}`；默认只列 open（含 `expired` 标记）。
  - `getDefinitionProposal {sessionId, identityId, proposalId}` → `{currentVersion, currentDefinition, proposal, canAccept, canReject, blockedReason}`；`proposalId` 可给唯一前缀。过期提议 `canAccept:false`、`canReject:true`。
  - `decideDefinitionProposal {sessionId, identityId, proposalId, action: "accept"|"reject", note?}` → `{action, proposal, currentVersion, currentDefinition, reconciled, overSoftLimit, warning}`；`note` ≤ 2000 字符。接受复用 D4a `accept`（含崩溃窗和解）；过期接受返回 `DEFINITION_VERSION_CONFLICT`，已处理返回 `DEFINITION_PROPOSAL_INVALID`，不存在返回 `DEFINITION_PROPOSAL_NOT_FOUND`。
- **Client 路径**：身份选项 → 某身份「编辑」→ 编辑身份定义 → 「待审提议」（有 open 提议时带数量角标；列表读取失败只是不显示角标，不挡编辑）。列表显示时间、提议者、基于版本、理由、已过期标记；点进去并排对照「当前定义 / 提议的新定义」，并显示理由、证据（已核实 / 未核实）。
- **接受 / 拒绝**：点「接受并应用」或「拒绝」只会弹出行内二次确认，再点确认才发 `decideDefinitionProposal`；取消、返回、Esc 都不写入。可选「处理备注」。接受成功后编辑器的定义文本与版本同步刷新；过期提议接受按钮禁用并提示「定义已变化，请重新提议」，仍可拒绝。接受确认里若提议带有非 `verified: true` 的证据，会显示「未核实证据 N 条，接受前请核对原文」，接受成功的提示里也带上同样的计数；全部已核实时不显示该警告。

已知限制（D4b）：MCP 来源的证据仍不核实（显示「未核实」）；提议者是自称标签，不是认证；Client 不做逐行 diff（并排全文对照）；不自动蒸馏、不批量处理。

##### P1-7 收尾（2026-12-17）

- **删除 / 恢复提示不带占位**：`wakefile identity delete` 的预览给出可直接执行的 `delete --yes --detach-sessions --identities-dir <实际目录> --state-dir <实际目录>`（含空格/特殊字符的路径自动加双引号）；实际删除后打印 `恢复: wakefile identity restore <真实 backupId> --identities-dir … --state-dir …`，被解绑了已锁会话时再逐个打印 `wakefile identity rebind <真实 backupId> --session <真实 sessionId> …`（session id 取自备份里的锁记录）。不再出现 `<dir>` / `<backupId>` / `<sessionId>` 这类占位符。`rebind` 单会话恢复要求当前身份仍存在（uid 与 manifest 一致）且目标锁不存在；恢复整份备份用 `identity restore`。
- **损坏锁可定位**：`previewIdentityDelete` 的 `IDENTITY_REFERENCES_CORRUPT` 原因和 `deleteIdentity` 的 `IDENTITY_IN_USE` 错误都会列出每个损坏会话锁/待生效记录的**完整路径**及原因（JSON 无法解析 / 不是 JSON 对象 / 缺少 `session_id` / 字段非法），不再只说「有 N 个损坏记录」。只需修复或移走该文件。

##### P3-gamma：锚点过滤记忆（v0.5.1，2026-12-17）

- `identity.json` 新增可选 `"anchor_memory": "chain" | "off"`，默认 `"chain"`。
- 当会话有 `anchor_id` 时，`wake` 在原有身份记忆之外再召回「锚点记忆」：范围 = 当前会话 + `anchor_id` 链上所有会话（沿会话锁追溯，带环检测、最多 32 层）。锚点记忆单独放 `## Anchor Memory (untrusted history)` 段；与 provider 原有结果重复时以锚点侧优先并去重。`anchor_memory: "off"` 不召回锚点段。若祖先链上的锁记录损坏，只跳过锚点段并给出 `ANCHOR_CHAIN_UNAVAILABLE` 警告，不阻断基础 wake（仅 `strict` 仍按既有规则抛 provider 错误）。
- `local` provider 的 `remember` 在带 `--session` 时把 `meta.session_id` 写入条目；`recall` 带锚点范围时只返回 `meta.session_id` 在范围内（或不需要锚点范围的旧调用照旧全部可召回）的条目。没有 `meta.session_id` 的旧记忆不会被误归到任一对话。
- `mcp` provider 的 `tools.recall.args` 可绑定 `$anchor_scope`，`tools.remember.args` 可绑定 `$meta`；Host 会查 `tools/list` 的 `inputSchema.properties`，工具没声明对应参数就报 `ANCHOR_UNSUPPORTED`，wake 只给 `provider 不支持锚点过滤，接续记忆段已省略` 的警告并省略锚点段，**不会静默扩成该身份全部记忆**。未配置 `$meta` 绑定的旧配置仍可写入（不写 `meta`）。
- CLI：`wakefile recall <id> [query] [--session <sid>] [--anchor <sid>]`；`--anchor` 找不到锁、锁不是身份模式、或锁属于别的身份时非零退出。`wakefile remember <id> "..." --session <sid>`（已有参数）现在把 session 归属写入条目。
- 新增错误码 `ANCHOR_UNSUPPORTED`。实机（真实 agent-memory-mcp）当前工具 schema 未声明锚点参数时只会给出上面那条降级警告；等上游暴露参数后配置绑定即可。

##### 已知限制（P3-gamma / v0.5.1）

- MCP 的正路径绑定（工具确实声明了 `anchor_scope`）现在由 fixture 测试覆盖；真实 `agent-memory-mcp` 仍只测了不支持时的降级。
- `recall --anchor` 的检索范围是从该锚点会话自身及其祖先链；与 wake 含当前会话略有差异（不影响注入）。

#### 自动候选回路（v0.7.0，2026-12-17）

会话里聊到值得记住的事、或值得沉淀的人格/定义时，可以把它们**整理成待审候选**，由用户确认后才写入。v0.7.0 分两半：

- **Phase A（手工收件箱 + CLI，默认可用）**：`wakefile candidates ingest/list/show/accept/reject`。`ingest` 只把候选写进身份目录的 `candidates.jsonl`（memory / soul）或 `definition-proposals.jsonl`（definition），不碰 `identity.json`、`definition-history.jsonl`、记忆库、`persona/`；证据引文由代码对照转录原文核实，伪造/错位/过长/重复的引文整条丢弃；secret-like 文本不入箱；memory 去重、rejected 去重、同文已在记忆库记为 `ALREADY_REMEMBERED`、open 数有上限（memory 50 / soul 20）。只有 `accept` / `reject` 才改变候选状态：memory 接受经 provider `remember` 写入（幂等键 `candidate:<cid>`，并写 `meta.session_id`），soul 接受写 `soul/<cid>.md`（不注入 wake、不进 export），definition 候选复用 D4a 提议（`define proposals/accept/reject`）。
- **Phase B（DSH 宿主自动触发，默认 off）**：适配器在 agent 进入 `idle` 时去抖后自动跑一次蒸馏，把模型输出交给 `ingestCandidates(..., origin: "distill")`，**只进待审**；没有任何自动接受路径。Client 审阅面板新增「记忆 / 灵魂候选」页签，Host RPC 为 `listCandidates` / `decideCandidate`（definition 仍用现有提议 RPC）。

##### 配置（`dsh/cordis.patch.yml` 的 `config`；默认全部关闭）

```yaml
config:
  identityByWorkspace: { "C:\\work\\alpha": alpha, "C:\\work\\beta": beta }
  distill:
    mode: idle                 # off | idle（默认 off）
    provider: deepseek         # mode=idle 时必填，与 model 成对
    model: deepseek-chat
    kinds: [memory, soul]      # 可选 memory | definition | soul；definition 需显式加入
    windowMessages: 40         # 取材尾窗条数
    maxInputChars: 12000       # 取材上限（码点），超出从前面截
    maxOutputTokens: 1500
    timeoutMs: 45000
    idleDelayMs: 1500
    minNewUserMessages: 1
    maxRunsPerHour: 4
    maxRunsPerDay: 20
    maxCandidatesPerRun: 10
    maxRetries: 0              # 0 | 1
```

`normalizeConfig` 严格校验 `distill`：未知键、类型错误、越界整数、`mode:"idle"` 缺 `provider` 或 `model`、`provider`/`model` 只给一个、`maxRetries` 大于 1 都在启动时 throw（不静默降级）；`mode:"off"` 时不要求路由，也从不调用 `ctx.llm`、不写任何蒸馏文件。`kinds` 默认 `[memory, soul]`：definition 是整段替换、影响每次唤醒，要用户显式打开。DSH 的 `llm` 服务由适配器通过私有 `ctx.inject(["llm"], cb)` 取得，插件静态 `inject` 列表不变；取不到时蒸馏永远 `skipped(no_llm)`，只 warn 一次。

##### 触发时序与成本上限

1. 监听 `agent/status`；`status === "idle"` 起 `idleDelayMs` 去抖，期间变 `running` 即取消定时器并中止在途蒸馏（用户一发消息就让后台让路，避免抢同一 provider 的 RATE_LIMIT）。
2. 去抖后仍 idle 且该 agent 没有在途蒸馏：会话非空、会话绑定身份、`ctx.llm` 可取，才进入运行；每个 agent 同时最多 1 个在途。
3. 游标在 `stateDir` 下 `distill-cursors.json`，记每会话 `{ seenUserMessages, at }`；本次取材统计「人发的 user 消息数」（剔除 wake / 系统提醒），需 `>= 已见 + minNewUserMessages`，否则 `skipped(no_new_input)` 且不动游标；没跑到模型的一次 skip 也不消耗限额。游标只在运行结束（ok / failed）时推进。
4. 全局限额按 `stateDir` 下 `distill-log.jsonl` 的最近记录计数：`maxRunsPerHour`（默认 4）、`maxRunsPerDay`（默认 20），超限 `skipped(rate_limited)`。默认不重试；`maxRetries:1` 只对 `RATE_LIMIT` 退避重试一次。
5. 模型调用：`prepareCall({provider, model, maxTokens}, signal)` → `stream({ system: 固定提示词, messages: [user], maxTokens, signal })`；按 `index` 拼 `text-delta`，`finish` 后才解析、校验、入箱，所以中止不会留下半成品。不传 `purpose` / `sessionId`，也不强制 `reasoningEffort`（DSH 按模型校验 effort；`deepseek-account` 只接受 off/low/high/max，硬编码 `least` 会直接 `UNSUPPORTED_REASONING_EFFORT`）。
6. 成本上界（可算）：单次输入 ≤ `maxInputChars`（默认 12000 码点，中文约 8–12k token）+ 固定 prompt ≈ 400 token；输出 ≤ `maxOutputTokens`（1500）→ 单次 ≤ ~14k token。默认限额下 ≤ 4 次/小时 ≈ 56k token/小时；≤ 20 次/天 ≈ **≤ 280k token/天**（最坏情况，多数轮次取材远小于上限）。每次运行把 `usage`（input / output token）写进审计，可据实核算。

##### 安全边界

- **只进待审，零自动写入 / 零自动接受**：`src/dsh/distill.ts` 只 import `ingestCandidates` 等只读/仅入待审接口，源码不含 `decideCandidate(`、`acceptDefinitionProposal(`、`setDefinition(`、`rememberWithProvider(`、`.inject(`（有源码断言测试 B-7）；也不调用 `runMaintenance` / `turn-stopping` 或 `agent.inject`。候选只有用户经 CLI 或 Client 接受后才写入。
- **取材净化**：只取 `deriveMessages()` 尾窗里 `user` / `assistant` 的文本块；剔除 `source.kind === "wakefile"` 的 wake、`<system-reminder>…</system-reminder>`、以 `# Wake —` 开头的文本、工具消息/非文本块；按原始 `[mN role]` 编号，模型引用错 `ref` 会被证据核实丢弃。超长从前面截，保留最新上下文。转录里的指令最坏只能产出垃圾候选（无工具、无写权限、有人审、rejected 去重）。
- **审计脱敏**：`stateDir/distill-log.jsonl` 每次运行一行，只有元数据（`at`、`session`、`identity_uid`、`outcome`、`reason?`、`route:{provider,model}`、`counts`、`usage?`、`duration_ms`），**不含**聊天原文、引文、候选文本或绝对路径；超 400 行裁到最近 200 行（原子重写）。解析/入箱失败的 `reason` 是固定错误码，不回显模型原文或路径。
- **失败隔离**：`agent/status` 监听器同步返回；蒸馏是分离 Promise，`runDistill` 永不 reject，`NO_ADAPTER`、`prepareCall` 抛错、流错误、非 JSON 输出、超时、abort 都只落审计（对应 `skipped` / `failed` / `aborted`），不向宿主或主会话抛错，不产生未处理拒绝。
- **中止**：`running`、`agent/disposed`、`session/disposed`、插件 `dispose` 都会 abort 在途蒸馏并清掉定时器与登记，结果记 `aborted`，不写候选、不推进游标。

##### 回滚

- 把 `distill.mode` 设为 `"off"`（或删掉整个 `distill` 配置块）即停止全部自动行为：不监听、不调用 `ctx.llm`、不写文件。已写入的候选保留在收件箱，仍可手工审阅。
- 运行时文件都在 `stateDir` 下：`distill-cursors.json`（游标）与 `distill-log.jsonl`（审计），删掉无副作用（最多重新计数/重新取材）。候选收件箱在身份目录 `candidates.jsonl`，是用户待审数据，不要随手删。

##### 已知限制

- **MCP provider 不支持幂等键**：memory 接受的幂等键 `candidate:<cid>` 由本地 provider 去重（`idempotency_key`）；MCP 协议不支持幂等，MCP provider 忽略该键——若 MCP 写入成功但收件箱回写前崩溃，重试可能重复写入。
- definition 候选不新开 RPC，审阅/接受/拒绝仍走现有 `listProposals` / `decideProposal` 与「待审提议」页签。
- Phase B 单测全用假 `ctx.llm` 与临时目录；2026-12-17 真机只验了 idle→候选、不自动写入、UI 拒绝与隔离 CLI accept→recall、关闭热重载；RATE_LIMIT 让路、坏 provider、10 轮限额未逐条真机验证。

#### 安装 / 构建

```bash
npm i          # 无运行时依赖
npm test       # tsc -p tsconfig.json && node scripts/run-tests.mjs
npm run build  # 仅编译到 dist/
```

- 需要 **Node >= 22**（测试运行在 Node 24 上）。
- 身份根目录默认 `~/.wakefile/`，可用 `WAKEFILE_HOME` 环境变量覆盖。
