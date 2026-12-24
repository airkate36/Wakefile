# Wakefile

> 把「一个 AI 助手」打包成可携带、可导出、可复刻、可换后端的身份目录 —— persona + handoff + wake 提示词 + 记忆 provider，都在一个文件夹里，往返不丢人格。

Wakefile（CLI `wakefile`，旧 `agent-id` 别名仍可用）是一个零运行时依赖的 Node CLI，也可以作为 DSH 宿主插件使用。它把身份保存为普通文件：可版本化、可迁移、可审计。设计底线：**代码不替用户做身份决定，所有身份写入都必须经人显式确认**。

[npm](https://www.npmjs.com/package/wakefile-core) · [CHANGELOG](CHANGELOG.md) · [COMPATIBILITY](COMPATIBILITY.md) · [设计思路](docs/设计思路.md) · [进阶说明](docs/进阶说明.md) · [历史文档](docs/history/)

## 安装

需要 **Node >= 22**（已适配 DSH `0.4.0-alpha.1`：2026-12-25 用户完全重启后确认 Wakefile 1.5.6、dsh-cost-meter 更新成功；兼容声明与升级回归见 [COMPATIBILITY.md](COMPATIBILITY.md)）。

从 npm 安装（包名 `wakefile-core`，命令 `wakefile`，旧 `agent-id` 别名保留）：

```bash
npm install -g wakefile-core
wakefile --version
```

不想全局安装也可以 `npm install wakefile-core`，再在项目内 `npx wakefile --version`。

从源码：

```bash
git clone https://github.com/airkate36/Wakefile.git
cd Wakefile
npm ci
npm test                     # tsc 编译 + 全量测试
node dist/src/cli.js --help  # 查看全部命令
```

想直接敲 `wakefile`：在本目录执行 `npm link`；未 link 时把下文 `wakefile` 换成 `node dist/src/cli.js`。

## 60 秒上手

```bash
# 1. 在 ./.demo 目录初始化一个演示身份（不碰 ~/.wakefile）
wakefile init demo --dir ./.demo

# 2. 查看身份
wakefile show ./.demo

# 3. 试跑唤醒：只打印提示词，不落盘
wakefile wake ./.demo --dry-run
```

不传 `--dir` 时，身份默认位于 `~/.wakefile/identities/<id>`：

- 用 `WAKEFILE_HOME` 覆盖身份根目录；旧 `AGENT_IDENTITY_HOME` 仍兼容。
- 回退规则按「可列出身份数」判断：`~/.wakefile` 不存在、或存在但列不出身份而旧 `~/.agent-identity` 有身份时，自动回退到旧目录，不丢已有身份；两库都有身份时用新库，并在 stderr 提示旧库位置与身份数（不污染 stdout）。

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `wakefile init <id> [--dir <path>]` | 初始化身份目录 |
| `wakefile list` / `show <id\|path>` | 列出 / 查看身份 |
| `wakefile wake <id\|path> [--dry-run] [--json] [--strict]` | 生成唤醒提示词；`--session` 写会话锁，`--anchor <sid>` 接续锚点，`--query` 覆盖召回查询 |
| `wakefile remember <id\|path> "text"` | 向当前生效的 provider 写一条记忆（可带 `--session` / `--keywords` / `--importance`） |
| `wakefile recall <id\|path> "query"` | 从记忆 provider 召回 |
| `wakefile define show\|set\|history\|revert ...` | 身份定义与版本历史 |
| `wakefile soul show\|history\|revert\|migrate ...` | 灵魂文本与版本历史（查看/回滚/迁移） |
| `wakefile candidates ...` | 待审候选收件箱（list/show/accept/reject/ingest） |
| `wakefile persona list\|preview ...` | 查看 / 预览人格包 |
| `wakefile export <id> [--out <dir>]` / `import <dir>` | 导出 / 导入身份目录包；`--out` 是父目录，`import` 接受父目录 |
| `wakefile trust <id> [provider]` | 查看 / 切换 provider 信任 |
| `wakefile choice ...` | 新会话身份选择与已锁会话切换人格包 |
| `wakefile identity delete\|restore\|rebind ...` | 删除（先备份）/ 恢复 / 重新绑定会话锁 |

`remember` 需要身份里先有 `providers.json`（最小可抄示例见下，另见 [`examples/02-local-jsonl/`](examples/02-local-jsonl/)）。完整参数以 `wakefile --help` 为准。

**最小 `providers.json`**（内置 `local` 后端，`data_dir` 指向身份目录内的记忆目录）：

```json
{
  "schema": 1,
  "default": "local",
  "providers": {
    "local": { "type": "local", "data_dir": "memory", "trusted": true }
  }
}
```

要点：`export --out <dir>` 的 `<dir>` 是**父目录**，实际写到 `<dir>/<id>-identity/`；`import <dir>` 既接受该 `<id>-identity/` 目录，也接受它的父目录。`soul migrate` 要求旧 `soul/*.md` 首行为 `<!-- candidate <id> | accepted at <ISO> | evidence: N quotes (transcript) -->`。`recall` 无 provider 时退出码 1；`show` 区分空 handoff `(empty)` 与缺失 `(missing)`；`wake --dry-run` 只打印中性提示、不落盘。`wake --query` 覆盖 Memory 段召回查询，`--anchor` 接续旧会话并额外召回锚点链（需 `agent-memory-mcp >= 0.3.0`，见 example 03）。

## 示例

三个示例共用同一角色 Nova，`identity.json`（含 `uid`）、`persona/`、`handoff.md` 完全相同，只是记忆后端逐级升级：

| 目录 | 多了什么 | 演示什么 |
| --- | --- | --- |
| [`examples/01-persona-only/`](examples/01-persona-only/) | 无 provider | 纯 persona + handoff 即可唤醒 |
| [`examples/02-local-jsonl/`](examples/02-local-jsonl/) | `providers.json` + `memory/local-memory.jsonl` | 内置 local JSONL 可召回、可 `remember` |
| [`examples/03-agent-memory-mcp/`](examples/03-agent-memory-mcp/) | MCP provider 配置 | 换后端不改身份；需另装 `agent-memory-mcp`（`>= 0.3.0`） |

## 在 DSH 里使用

先 `npm run build`，再在 DSH 的 Plugins → Add plugin 选择本仓库目录（或 `plugin_manager` 的 `install_bundle { target: "<本仓库目录>" }`）。`dsh/cordis.patch.yml` 是 Host bundle，配置写在它的 `config` 里：

```yaml
- insert:
    - id: wakefile
      name: wakefile
      config:
        identity: nova          # slug 或路径
        # identityByWorkspace:  # 可选：按 DSH 工作区映射身份
        #   "C:\\work\\alpha": alpha
```

- 新会话可选择身份 / 人格（人格仅在存在非默认人格包时出现），或「接续旧对话」沿用其身份；会话首次注入 wake 即写锁，之后不能换身份，但可换人格包。
- 身份与人格包的删改管理、候选整理入口在新会话页的齿轮里，也在 DSH 原生「设置 → Wakefile 设置」里；两处复用同一面板。**候选整理默认关闭**，开启后只产出待审候选，由人决定接受或拒绝，绝不自动写入。
- 「设置 → Wakefile 设置」为成长式渐进导航：起步只显示概览 / 身份 / 会话 / 系统，右上「＋ 添加能力」逐步启用记忆 / 整理 / 人格 / 灵魂等能力页签（已启用能力按身份持久化；已启用能力可「停用」，停用只隐藏入口、不删任何数据，停用后可在能力页重新启用）。灵魂页可新建（6 个一键模板 + 3 问草稿引导）、编辑（行内红/绿 diff 预览）、删除与「回到此版」回滚；设置页的身份选择器只切换「当前查看对象」，不改变当前会话已锁定的身份。
- 灵魂候选默认关闭，需在候选整理里勾选「灵魂」才产出/审阅；接受灵魂候选会新增灵魂版本并提示「灵魂版本更新为 vN」；`wakefile soul revert` 新增版本而非删除历史；旧 `soul/*.md` 用 `wakefile soul migrate` 迁移：已有 active/history 时按 id/candidate_id 去重，只把缺失旧条目追加成一个新版本，无缺项时幂等不写。wake 读取损坏的灵魂状态时默认跳过灵魂节并记 `SOUL_UNAVAILABLE` 警告；`onError: error` 或 `--strict` 仍报错。
- wake 头部带中英文「身份优先级」声明；`resume` / `clear` / `compact` 与 DSH 原生压缩后按需保持或重注同一身份。
- 与 billion-context 共存：检测到其配置时自动把 wake 保护标记并入 `compress.protectedUserPatterns` 并请求热重载；设 `WAKEFILE_BILI_ADAPTER=off` 可关闭。
- 身份缺失、锁冲突、注入失败只告警并跳过，不阻塞 DSH 创建会话。

细节见 [进阶说明](docs/进阶说明.md)、[COMPATIBILITY.md](COMPATIBILITY.md) 与 [CHANGELOG.md](CHANGELOG.md)。

## 安全与权限

- **零运行时依赖**：只用 Node 内置模块；仅开发依赖 TypeScript 与 `@types/node`。
- **写入要人确认**：身份定义、人格包、记忆、候选与提议都只由人显式操作或接受后落盘；自动整理默认关闭，只进待审收件箱。
- **记忆 provider 要信任**：MCP provider 必须 `trusted: true` 且 `trusted_fingerprint` 与当前配置匹配才会启动；改动命令、参数、环境变量、工具绑定或超时后需重新 `wakefile trust <id> <provider>`。
- **导入默认不可信**：导入后所有 provider 的 `trusted` 被清空；`--keep-uid` 会故意克隆同一 uid、共用会话锁与记忆命名空间，风险自担。
- **导出不带走记忆数据**：`memory/` 永不导出；导出/导入对路径白名单与哈希做校验，导入时拒绝符号链接与越界路径。
- **删除先备份**：`identity delete` 默认只预览引用；被锁会话引用时须显式 `--detach-sessions`，身份目录先备份到 `state/trash/`，可用 `identity restore` / `identity rebind` 恢复。
- 当前不做：向量检索、加密、多租户、DID/签名、zip 打包。

## 文件在哪

身份目录（默认 `~/.wakefile/identities/<id>/`）：

```
<id>/
├─ identity.json      # 必需：uid（UUIDv7）、id、name、description、definition?
├─ persona/*.md       # 分块人格
├─ persona-packs/<slug>/pack.json + *.md   # 命名人格包（可选，default 为保留名）
├─ handoff.md         # 交接
├─ wake.json          # wake 配置（include 等）
├─ providers.json     # 记忆后端 + trusted
├─ definition-history.jsonl  # 身份定义版本历史（可选）
├─ soul/              # 灵魂文本（active.json + history.jsonl，版本化、可回滚）
└─ memory/            # 记忆后端数据（永不导出）
```

状态目录默认 `~/.wakefile/state/`（`--state-dir` 覆盖）：`sessions/` 会话锁、`pending/` 待生效选择、`trash/` 删除备份、`distill-cursors.json` / `distill-log.jsonl` 自动整理游标与审计。

仓库：

| 路径 | 内容 |
| --- | --- |
| `src/` | CLI 与核心：身份、人格、wake、provider、导出导入、定义/提议、候选、会话选择 |
| `src/dsh/` | DSH 宿主适配器（生命周期注入、RPC、蒸馏、bili 共存） |
| `client/client.js` | DSH Web Client 插件（身份/人格入口、设置与候选审阅界面） |
| `dsh/cordis.patch.yml` | 插件 bundle 声明与默认配置 |
| `examples/` | 三个可运行示例 |
| `test/`、`scripts/` | 测试与评测脚本（`run-tests.mjs`、`eval-identity.mjs`） |
| `docs/进阶说明.md` | 进阶概念与配置说明 |
| `docs/history/` | v0.1 设计稿/规格/任务与 T1–T3 报告存档（不代表当前实现） |

## 开发与测试

```bash
npm ci
npm run build     # 仅编译到 dist/
npm test          # tsc 编译 + 全量测试（scripts/run-tests.mjs）
npm run eval:l1   # 身份一致性 L1 确定性评测（隔离临时 home）
```

需要 Node >= 22。测试环境、已知限制与实测记录见 [COMPATIBILITY.md](COMPATIBILITY.md) 与 [CHANGELOG.md](CHANGELOG.md)。

## 文档索引

- [CHANGELOG.md](CHANGELOG.md) — 版本记录；末尾存档了精简前的 README 全文（v0.1–v1.2.1）
- [COMPATIBILITY.md](COMPATIBILITY.md) — DSH 版本兼容矩阵、升级检查点、回退清单
- [docs/设计思路.md](docs/设计思路.md) — 四层边界、会话与人工确认、插件结构和界面取舍的公开设计说明
- [docs/进阶说明.md](docs/进阶说明.md) — 身份定义与提议、人格包、记忆 provider 与锚点、候选整理、会话锁、适配器与删除恢复
- [docs/history/](docs/history/) — v0.1 历史文档存档
