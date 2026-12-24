# COMPATIBILITY — DSH 版本适配台账

Wakefile（曾用名 agent-identity）依赖 DSH 的宿主接口（bundle patch、client slot、Host RPC、`agent/created`、`agent/pre-step`、sessionQuery 等）。DSH 更新频繁，本文件按「只记实测组合、未测不沿用旧结论」维护。

## 当前兼容声明（v1.5.6）

| 项 | 实测 / 声明 |
|---|---|
| DSH | `0.4.0-alpha.1` 为 v1.5.6 的适配目标，`engines.dsh` 已声明 `^0.4.0-alpha.1`；Windows 本地单测通过，2026-12-25 02:37:36 用户完全重启（本机进程启动时间）后确认 Wakefile 1.5.6，并确认 `dsh-cost-meter` 更新成功。`0.3.0-rc.4` 为上一层已验证的 0.3 线版本；更早的 `0.3.0-rc.2` 只保留在下方历史台账，其他版本（含更新 rc/正式版）**未测**。`engines.dsh` 声明范围不等于已验证。 |
| Node | 引擎 `>=22`；发布门实测 Windows + Node `24.22.1` + npm `11.19.1`；v1.5.5 的 Linux GitHub Actions 发布门另已通过（Node 24）。v1.0.0 干净目录 571 tests = 567 pass / 4 skip / 0 fail；v1.1.0 改名后 620 tests = 616 pass / 4 skip / 0 fail；v1.4.0 668 tests = 664 pass / 4 skip / 0 fail；v1.4.1 670 tests = 666 pass / 4 skip / 0 fail；v1.5.0 676 tests = 672 pass / 4 skip / 0 fail；v1.5.1 676 tests = 672 pass / 4 skip / 0 fail；v1.5.2 702 tests = 698 pass / 4 skip / 0 fail；v1.5.4 722 tests = 718 pass / 4 skip / 0 fail（tag 的 Linux CI 1 项失败，未发布）；v1.5.5 727 tests = 723 pass / 4 skip / 0 fail（4 skip 为既有 Windows 符号链接权限用例）。 |
| billion-context（bili） | `0.1.219` 共存适配：v1.2.1 起启动时自动把 `<!-- wakefile:` 与 `<!-- agent-identity:` 合并进 bili `compress.protectedUserPatterns` 并请求热重载；无 bili 跳过。旧标记的折叠保护于 2026-12-16 实测；v1.2.1 单测覆盖合并/幂等/坏 JSON 不写；新 `<!-- wakefile:` 的真实压缩端到端未单独重跑。 |
| 运行时依赖 | 零运行时依赖；仅 devDependencies `typescript`、`@types/node`。 |
| v1.0.0 真机状态 | 发布门已过：编译、全部单测、干净目录、`npm pack` 安装冒烟。**尚未针对 v1.0.0 再跑一遍 DSH 完全重启后的 4 项真机冒烟**；发布后按下方回归清单复验并在此补记。 |

### 版本台账

| wakefile | DSH | Node | 单测（总/通过/跳过/失败） | 真机验收 | 未解决接口差异 |
|---|---|---|---|---|---|
| **v1.5.6** | 0.4.0-alpha.1 | 24.22.1 | **727 / 723 / 4 / 0（本次实测）** | **2026-12-25 02:37 用户完全重启后确认 Wakefile 1.5.6、dsh-cost-meter 更新成功；`v1.5.6` tag 的 Linux Actions run `51646350872` 通过并发布 npm `latest=1.5.6`（含 provenance）** | 仅版本/引擎范围适配，无功能变化 |
| **v1.5.5** | 0.3.0-rc.4 | 24.22.1 | **727 / 723 / 4 / 0（lead 修复后实测）** | v1.5.4 功能集 + local provider `data_dir` 跨平台绝对路径校验；Windows 本地测试通过；`v1.5.5` tag 的 Linux Actions run `50471773658` 通过并发布 npm `latest=1.5.5`（含 provenance）。 | 同 v1.5.4 |
| **v1.5.4（未发布）** | 0.3.0-rc.4 | 24.22.1 | 722 / 718 / 4 / 0（Windows 本地）；Linux CI 722 / 721 / 0 / 1 | **真实隔离 e2e（`agent-memory-mcp 0.3.0`）：T2 原始验收覆盖 remember 带 keywords/importance/meta 落盘、接续锚点与动态 query；lead 最终修复后重跑隔离真实 MCP，验证 raw recall 普通/锚点去重、wake 三段查询来源、keywords/importance 落盘和第 9 个关键词被拒；详见 `docs/验收-Wakefile-v1.5.4-20261219.md`。Windows 未在本机线上 profile 重装或重启实机；tag CI 失败，未上 npm。** | 需 `agent-memory-mcp >= 0.3.0` 才有 anchor_scope/meta；0.2.0 降级（anchor 省略、meta 回退无 session_id） |
| **v1.5.2** | 0.3.0-rc.4 | 24.22.1 | **702 / 698 / 4 / 0（lead 实测）** | **六项试用修复（双目录回退/local 可删/export 校验+import 父目录/soul migrate 全坏非零/dry-run 中性提示/show 口径+recall 非零）；已打 tag；用户手动完全重启后设置徽章 v1.5.2 已验** | 无新增已知差异 |
| **v1.5.1** | **0.3.0-rc.4** | 24.22.1 | **676 / 672 / 4 / 0（本次实测）** | **2026-12-19 00:06:32 用户手动完全重启（DSH 0.3.0-rc.4）验收通过：设置徽章 v1.5.1；起步态只显示概览/身份/会话/系统；启用「灵魂」后页签出现；点「停用」后页签隐藏、停留能力页、不删数据；重新启用恢复。** | 无新增已知差异 |
| **v1.5.0** | 0.3.0-rc.2 | 24.22.1 | **676 / 672 / 4 / 0（本次实测）** | **2026-12-18 真机 UI 验收通过：逐步能力启用、灵魂页/模板/3 问草稿、capability persist 均正常；设置页身份选择器只切「查看对象」，不改变当前会话已锁身份。** | 无新增已知差异 |
| **v1.4.1** | 0.3.0-rc.2 | 24.22.1 | **670 / 666 / 4 / 0（本次实测）** | **2026-12-18 21:16:31 用户手动完全重启通过：设置标 v1.4.1；用临时身份 qa-soul-ui 真机验 soul 候选显示与接受（toast「已接受候选，灵魂版本更新为 v1」，CLI accepted/soul v1）；temp identity 及文件已删除；GLM-5.4 独立验收无 P0/P1。** | soul migrate 可合并已有 active/history；wake 坏 soul 默认降级、error/strict 仍报错 |
| **v1.4.0** | 0.3.0-rc.2 | 24.22.1 | **668 / 664 / 4 / 0（本次实测）** | **2026-12-18 20:48:57 用户手动完全重启通过：设置标 v1.4.0；整理页 soul 可勾选，保存后 settings-overrides.json 含 soul，撤回后恢复 [memory, definition] 且 mode=off/maxRunsPerHour=4；记忆页 Wake 注入显示「人格、定义、灵魂、交接」。隔离 CLI 验证 soul ingest→accept→v1→wake 输出 `## 灵魂（v1）`（身份定义后、Handoff 前）→revert 0→无灵魂节；export/import 往返一致。GLM-5.4 独立复核无 P0/P1 代码 bug，P1 文档过时已修。候选审阅 soul 行未在真机 UI 逐条点按（组件测试覆盖）。** | soul 候选解禁；不改 schema/wake 段序；已知限制：已有 active/history 的旧 soul/*.md 不会被 migrate 自动纳入（先 accept 再 migrate 会报 SOUL_ALREADY_INITIALIZED），需人工合并 |
| **v1.2.3** | 0.3.0-rc.2 | 24.22.1 | **626 / 622 / 4 / 0** | **2026-12-18 04:10:00 完全重启通过：新会话仍只显身份+齿轮（无默认人格 chip）；DSH 原生设置左侧出现「Wakefile 设置」，打开后显示管理身份/管理人格包/候选整理，点进「管理身份」可见 nova/远/青岚** | 仅加 settings.section，不改 schema/wake/锁/段序 |
| v0.4.2 | 0.3.0-rc.2 | 24.x | 391 / 387 / 4 / 0 | 2026-12-17 完全重启后手工验证通过 | 无记录 |
| v0.4.3 | 0.3.0-rc.2 | 24.x | 422 / 418 / 4 / 0（tag 重打后记录） | 2026-12-17 02:27 完全重启后通过（新会话即时候选/入口、5s+ 无新 crash） | 5 条 S3 记 backlog（删除保护依赖 stateDir 完整、rmSync 非原子、gist reason 透传、anchorDetail 双读无缓存、归档后行标题暂回落） |
| v0.6.1 | 0.3.0-rc.2 | 24.x | —（以各提交记录为准） | 沿用 0.3.0-rc.2 真机环境；无独立升级记录 | — |
| **v1.0.0** | **0.3.0-rc.2（声明/历史实测）** | **24.22.1（本次实测）** | **571 / 567 / 4 / 0（本次实测）** | 干净目录 + pack 冒烟通过；DSH 真机 4 项冒烟待发布后补记 | 无新增已知差异 |
| v1.1.0 | 0.3.0-rc.2 | 24.x | 612 / 608 / 4 / 0 | 发布 tag 保持原样；自动候选 Phase B 初版；发布后真机修复未移动此 tag | Phase B 实机有 client id、reasoningEffort、prepared config 三处问题，均在 v1.2.0 修复 |
| **v1.2.0** | **0.3.0-rc.2** | **24.22.1** | **620 / 616 / 4 / 0（本次实测）** | **2026-12-17 22:21:53 完全重启通过：wakefile-core 载入、新会话入口/菜单、显式选青岚首问直接答青岚、日志新 wake 标记与 source.kind=wakefile（新会话仅 1 条新 wake）**；自动蒸馏 R-1/R-2/R-3(隔离 CLI accept+recall、UI reject)/R-7 已验，R-4~R-6 未逐条真机（单测覆盖）；旧会话 read-only 去重兼容由单测覆盖 | 新标记 bili 折叠未单独复测；旧目录/旧会话只读兼容保留；npm 尚未 publish；7 个测试会话已归档 |
| **v1.2.1** | **0.3.0-rc.2** | **24.22.1** | **624 / 620 / 4 / 0（本次实测）** | 单测全过（新增 4 条 bili adapter）；真实 profile 与 bili 配置已恢复默认蒸馏关闭；本版本未再请用户重启真机 | 新 `<!-- wakefile:` 的真实 bili 压缩端到端未单独复测；npm 未 publish、未建 GitHub Release |
| **v1.2.2** | **0.3.0-rc.2** | **24.22.1** | **624 / 620 / 4 / 0（本次实测）** | **2026-12-18 03:18:24 完全重启通过：新会话只显身份+齿轮（仅默认人格包时不显人格）；齿轮设置含管理身份/管理人格包/候选整理；候选整理自动关、记忆默认开、身份定义默认关、灵魂显示后续版本；管理身份与人格包面板可打开；默认无 distill 日志/候选** | 不改 schema/wake 段序；soul 导出与注入推迟到灵魂版本 |

> 表中「—」表示该次发布准备未重新量测，不沿用旧数字。4 条 skip 为 Windows 符号链接权限受限的既有用例，非新增跳过。

## 升级检查点（DSH 升级时按顺序过 7 处）

1. **`engines.dsh` 与 Node**：核对新 DSH 版本与 `package.json` 的 `engines`（Node `>=22`、`dsh` 范围），不匹配先记录再决定是否放宽/收紧。
2. **`dsh.client` 注入名、exports 根、bundle patch**：`dsh/client`（`platform: web`、`immediately`、`inject` 列表）、`exports` 根与 `./client`、`dsh/cordis.patch.yml` 的 bundle 装载结构是否仍被接受。
3. **Client slot id 与参数**：`conversation.hero.options` 等 slot 的名称、注册方式与入参是否变化。
4. **`ctx.inject` 必需的 Host 服务名**：`connection` / `webserver` / `agents` / `workingDirectory` / `sessionQuery` / `workspaceController` 是否仍存在、是否仍需显式声明。
5. **`connection.rpc.handle` 返回形状与 `/wakefile` 通道**：RPC 注册/响应封装、错误形状与 channel 路由是否变化。
6. **`agent/created` 的 source 集合与 `agent/pre-step` 决策形状**：`startup` / `resume` / `clear` / `compact` 的实际发射情况，pre-step 决策与注入接口形状。
7. **读侧接口**：`sessionQuery`、`workspaceController`、`workingDirectory`、`session/event`（`compaction/end` 等）与 compaction 相关读取/事件形状。

## 每次升级后的最低回归

- `npm test` 全绿且**无新增跳过**（记录总数与通过/跳过/失败数字）；必要时另跑干净目录 `npm ci && npm test`。
- 完全退出并重启 DSH 后做 4 个冒烟：
  1. 新会话的身份 / 人格入口可选；
  2. 锁定后切人格包不换身份；
  3. 接续旧对话列表：摘要（gist）与详情可用；
  4. 非映射工作区仍可显式选身份（不选直接发送则不注入）。
- 检查 `wakefile` 日志无报错 / 无新增 crash。
- 若外部压缩器（bili）接管上下文：确认 wake 的 `<!-- wakefile:` 标记仍在保护列表，折叠后身份仍生效。
- 将结果补记入上方版本台账（版本、日期、结果、未解决差异）。

## 不兼容时怎么办

- 在台账标「**未适配 DSH x.y.z**」，把失败测试名或报错原文写入，再决定补丁或回退到已测 DSH；**不静默降级、不假称兼容**。
- `engines.dsh` 未覆盖或检查点未过的版本，不得在 CHANGELOG / README 中写成「已验证」。
- 回退路径：保留上一版已测组合的 tag 与安装包，先恢复到已测 DSH 版本再排查。
