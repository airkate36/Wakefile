# agent-identity

> 一句话定位：**把「一个 AI 助手」打包成可携带、可导出、可复刻、可换后端的身份目录** —— persona + handoff + wake 提示词 + 记忆 provider，都在一个文件夹里，往返不丢人格。

`agent-identity` 是一个零运行时依赖的 Node CLI。v0.1 提供：初始化 / 查看 / wake 生成（dry-run、json、strict、digest）/ 会话锁 / 本地 JSONL 记忆 / MCP stdio 记忆 / 导出导入；v0.1.1 增加 DSH 宿主适配器；v0.1.2 在 wake 头部加身份优先级声明，避免旧长期记忆（如 meow-memory）里的名字把当前会话身份盖掉；v0.1.3 增加按 DSH 工作区映射身份（`identityByWorkspace`），未映射的工作区不注入身份。

---

## 60 秒上手

```bash
# 0. 安装与构建（Node >= 22）
npm i
npm test          # 编译 + 跑测试

# 1. 初始化一个身份
node dist/src/cli.js init nova
#    生成 ~/.agent-identity/identities/nova/identity.json + persona/00-base.md + handoff.md

# 2. 试跑唤醒（不落盘，只打印提示词）
node dist/src/cli.js wake nova --dry-run
```

> v0.1 的 `init` / `wake` / `list` / `show` / `recall` / `export` / `import` / `trust` 已全部合并到 main，可直接运行。若想用 `agent-id` 这个命令名，可在本目录执行 `npm link`。

导出 / 导入 / 信任管理（未 `npm link` 时把 `agent-id` 换成 `node dist/src/cli.js`）：

```bash
node dist/src/cli.js export nova                # 导出到 ./nova-identity/
node dist/src/cli.js import ./nova-identity     # 导回，provider 强制不可信
node dist/src/cli.js import ./nova-identity --as nova2   # 换 slug，uid 不变
node dist/src/cli.js trust nova                 # 列出 provider 及 trusted 状态
node dist/src/cli.js trust nova local           # 切换 local 的 trusted（true ↔ false）
```

---

## DSH 宿主适配器（v0.1.1 起）

先构建本包（`npm run build`），再用 DSH 的 Plugins → Add plugin 选择本目录（或 `plugin_manager` 的 `install_bundle { target: "C:\\work\\projects\\agent-identity" }`）。包内 `dsh/cordis.patch.yml` 是一个 Host bundle：装好后，每个 `source = startup` 的新会话在创建完成前都会按身份目录的 `wake.json` 生成 wake，并通过 `agent.inject()` 注入。核心的 identity / persona / handoff / provider recall / 会话锁仍在 CLI 和插件之间共用。

适配器配置写在 `dsh/cordis.patch.yml` 的 `config`（改完重新安装或让 DSH 重新组合；不要用文本编辑器手改 profile 的 package.json）：

```yaml
- insert:
    - id: agent-identity
      name: agent-identity
      config:
        identity: nova          # slug 或路径；也可用 identityDir 直接指定
        # identityDir: C:\Users\你\.agent-identity\identities\nova
        # identitiesDir: ...
        # stateDir: ...
        # identityByWorkspace:   # 可选：按 DSH 工作区目录绑定身份；未命中的工作区不注入
        #   "C:\\work\\alpha": alpha
        #   "C:\\work\\beta": beta
```

行为边界：

- 只在 `startup` 注入；`resume` / `clear` / `compact` 当前跳过（留给后续版本）。
- wake 头部带中英文「身份优先级」声明：若其他已注入记忆或工作区说明里的名字/角色与本会话身份冲突，以 wake 为准。实测 meow-memory 的旧长期记忆会在首轮覆盖注入身份，所以这条声明是必需的。
- 身份选择顺序：`identityDir` → `identity` → `identitiesDir` 下唯一的身份；有多个身份时必须配置 `identity`。
- `identityByWorkspace` 存在时优先按当前 DSH 工作区目录选身份（从 `workingDirectory.ensure(agent)` 取得，长路径前缀优先）；未命中的工作区跳过、不注入，也不会回退到 `identity`。
- 会话首次注入会写入状态目录的会话锁；同一会话不能跨身份切换。
- `wake.json` 的 `include` 含 `provider` 时会按配置召回，失败遵循 `on_error` 降级并记录 warning。
- 身份缺失、锁冲突、注入失败只打印 `[agent-identity]` warning 并跳过，不阻塞 DSH 创建会话。

---

## 三个示例（共用同一角色 Nova，仅增量文件）

| 目录 | 多了什么 | 证明什么 |
| --- | --- | --- |
| [`examples/01-persona-only/`](examples/01-persona-only/) | 无 provider | 纯 persona + handoff 即可唤醒 |
| [`examples/02-local-jsonl/`](examples/02-local-jsonl/) | `providers.json` + `memory/local-memory.jsonl` | 内置 local JSONL 记忆 |
| [`examples/03-agent-memory-mcp/`](examples/03-agent-memory-mcp/) | MCP provider 配置 | 换后端不改身份、不丢人格 |

三个目录的 `identity.json`（含 `uid`）、`persona/`、`handoff.md` **完全相同**；只是记忆后端逐级升级。
`03` 是配置示例，**不会真连网**，要跑需自行安装 `agent-memory-mcp`。

---

## 核心文件表

| 文件 | 作用 | 谁负责 |
| --- | --- | --- |
| `src/cli.ts` | 入口 + 命令分发 | T1（冻结） |
| `src/identity.ts` / `src/persona.ts` / `src/wake.ts` | 身份 / 人格 / 提示词 | T1 |
| `src/session.ts` | 会话锁 | T1 |
| `src/provider/` | provider 契约 + local / mcp | T2 |
| `src/export.ts` | 导出：目录包 + manifest + 白名单 | T3 |
| `src/import.ts` | 导入：校验 + 原子复制 + 强制不可信 | T3 |
| `src/commands/{export,import,trust}.ts` | CLI 子命令 | T3 |
| `src/dsh/index.ts` / `dsh/cordis.patch.yml` | DSH host 适配器：startup 会话 wake 注入 | v0.1.1 |
| `test/*.test.ts` | 安全与往返测试 | T1/T2/T3 |
| `examples/` | 三个可运行示例 | T3 |

### 身份目录结构

```
identities/<id>/
├─ identity.json      # 必需：uid（UUIDv7）、id、name、description…
├─ persona/*.md       # 人格（预算内拼接）
├─ handoff.md         # 交接
├─ wake.json          # wake 配置
├─ providers.json     # 记忆后端 + trusted
└─ memory/            # 后端数据（永不导出）
```

---

## Non-goals（v0.1.1 不做）

- 不做 zip 打包（导出是目录包）；不做 provider 侧 export。
- 不做 DSH 管理界面、身份切换 UI、`resume`/`clear`/`compact` 注入；v0.1.1 只做新建会话的 Host wake 注入。
- 不做 `skills/` 加载或执行；不做 `memory.scope` / 多租户 / 权限 / 加密 / DID / 签名。
- 不做向量检索、反思、衰减、卷宗；不做 fork/branch、历史导入、定时任务、网络服务。
- 不为过审引入任何运行时第三方依赖（`node:` 内置模块 + TypeScript 即可）。

---

## 安装 / 构建

```bash
npm i          # 无运行时依赖
npm test       # tsc -p tsconfig.json && node scripts/run-tests.mjs
npm run build  # 仅编译到 dist/
```

- 需要 **Node >= 22**（测试运行在 Node 24 上）。
- 身份根目录默认 `~/.agent-identity/`，可用 `AGENT_IDENTITY_HOME` 环境变量覆盖。
