# agent-identity

> 一句话定位：**把「一个 AI 助手」打包成可携带、可导出、可复刻、可换后端的身份目录** —— persona + handoff + wake 提示词 + 记忆 provider，都在一个文件夹里，往返不丢人格。

`agent-identity` 是一个零运行时依赖的 Node CLI。v0.1 提供：初始化 / 查看 / wake 生成（dry-run、json、strict、digest）/ 会话锁 / 本地 JSONL 记忆 / MCP stdio 记忆 / 导出导入；v0.1.1 增加 DSH 宿主适配器；v0.1.2 在 wake 头部加身份优先级声明，避免旧长期记忆（如 meow-memory）里的名字把当前会话身份盖掉；v0.1.3 增加按 DSH 工作区映射身份（`identityByWorkspace`），未映射的工作区不注入身份；v0.2.0 增加 DSH 生命周期身份保持：`resume`/`clear`/`compact` 先查当前可见消息，已在就不重复，原生压缩（含 `/compact`）把 wake 压掉则重建并重注同一身份；v0.2.1 补上记忆写入闭环：内置 `local` provider 可写（`remember` 追加 JSONL、幂等），MCP provider 支持 `tools.remember` 绑定（真实 `agent-memory-mcp` 的 `memory_remember`），新增 CLI `agent-id remember <id|path> "内容"` 只写当前唯一生效的 provider；`--version` 与 MCP clientInfo 统一读 `package.json` 版本。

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

# 3. 写入一条记忆（需要 providers.json；格式见 examples/02-local-jsonl）
node dist/src/cli.js remember nova "用户偏好中文回答"
```

> `init` / `wake` / `list` / `show` / `recall` / `remember` / `export` / `import` / `trust` 已全部合并到 main，可直接运行。若想用 `agent-id` 这个命令名，可在本目录执行 `npm link`。`remember` 只写 `providers.json` 当前生效的那一个 provider（`default`，或仅有一个 provider 时的那个）；没有 provider、或该 provider 不支持 remember 时失败退出（非零），不会假装成功。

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

- `startup`：新建会话在创建完成前无条件注入 identity wake（v0.1.1 起的行为）。
- `resume` / `clear` / `compact` 生命周期身份保持（v0.2.0）：
  - 先按与 `startup` 相同的方式解析身份（含 `identityByWorkspace` 工作区映射，未命中的工作区静默跳过、不回退）；`workingDirectory.ensure` 失败等只 warn 并跳过。
  - 注入前用 `agent.session.deriveMessages()` 检查当前 model-visible surface：已有 `source.kind === 'agent-identity'` 且 uid 与本次解析身份相同的 wake → 不注入、不重新生成、不写会话锁；存在别的身份的 wake、或会话锁指向别的身份 → warn 并跳过；可见消息里没有 identity wake → 才重建 wake 并 `agent.inject()`。
  - 缺失或抛错的 `deriveMessages()` 视为「无法判断」，非 `startup` 保守跳过（warn），不冒险制造重复；`startup` 不依赖它，行为不变。
  - 说明：当前 DSH 只发射 `startup` / `resume` 两种 `agent/created` source；`clear` / `compact` source 属预留（联合类型里有，但尚无发射点），适配器已支持并有单测。
- DSH 原生压缩（v0.2.0）：DSH 自己的手动/自动压缩不重建 agent、不触发 `agent/created`，所以适配器另监听 `session/event` 的 `compaction/end`（不是 `agent/created`）。仅在 `compaction/end` 不带 `error`（成功、post-commit、替换后的 surface 已生效）时处理：按 session 找到创建时登记的 live agent，用登记时的 `effectiveConfig`；若压缩后可见消息里仍有同 uid wake → 不注入；若 wake 被压掉 → 重建同一身份 wake 并 `agent.inject()`。未登记的 session、失败压缩、其他事件、已 `agent/disposed` 的 agent 都忽略。`agent/disposed` / `session/disposed` 会清掉内存登记。（若 profile 由 billion-context 接管压缩，DSH 原生 `/compact` 会被它关闭，见下节；此时不触发本路径。）
- 同一 agent 的压缩重注有 per-entry 并发保护：一次构建/注入进行中时再来 `compaction/end` 先跳过，结束（含失败）后清标志，因此不会因重复/并发事件注入两针；若观测到压缩后的历史已经不再保留旧 wake，后续再次成功压缩可在下一轮补注。
- wake 头部带中英文「身份优先级」声明：若其他已注入记忆或工作区说明里的名字/角色与本会话身份冲突，以 wake 为准。实测 meow-memory 的旧长期记忆会在首轮覆盖注入身份，所以这条声明是必需的。
- 身份选择顺序：`identityDir` → `identity` → `identitiesDir` 下唯一的身份；有多个身份时必须配置 `identity`。
- `identityByWorkspace` 存在时优先按当前 DSH 工作区目录选身份（从 `workingDirectory.ensure(agent)` 取得，长路径前缀优先）；未命中的工作区跳过、不注入，也不会回退到 `identity`。
- 会话首次注入会写入状态目录的会话锁；同一会话不能跨身份切换。
- `wake.json` 的 `include` 含 `provider` 时会按配置召回，失败遵循 `on_error` 降级并记录 warning。
- 身份缺失、锁冲突、注入失败、压缩重注失败、可见消息不可读只打印 `[agent-identity]` warning 并跳过，不阻塞 DSH 创建会话，也不向 `session/event` 外抛错。

### 与 billion-context 共存（实测 v0.2.1）

当 profile 由 `billion-context`（bili）接管上下文压缩时，它的 bundle 会关闭 DSH 原生 `compaction-basic` 自动压缩与 `command-compact`（`/compact`）；压缩由 bili 在出站请求上完成，只改发给模型的内容，不改 DSH 会话文件。因此：

- 上节的 `compaction/end` 补注不会触发；此时靠 bili 的保护配置让 wake 永不被折叠。
- 在 bili 配置文件（Windows 为 `C:\Users\<你>\.config\billion-context\billion-context.json`）加入：

```json
{
  "compress": {
    "protectedUserPatterns": ["<!-- agent-identity:"]
  }
}
```

  然后热重载 bili 配置，例如 `POST http://127.0.0.1:18787/__bili/config/reload`（端口按 `~/.local/state/billion-context/port-zone.json`；本机 dsh 车道是 18787），或下一次启动时生效。wake 头部固定带 `<!-- agent-identity: <uid> -->`，bili 会把命中的用户消息标为 PROTECTED、不参与折叠。
- 2026-12-16 实测（bili 0.1.219）：配置后在新 alpha 会话里调用 `compress` 折叠早期消息为 b1；原 wake `m00001`（689 token）在 `acp_status` 中仍为 PROTECTED、不在 b1 内；压缩后的回答仍是「我是远（alpha），example 工程的项目总监」。该配置是 bili 侧设置，本包不会自动改你的 bili 配置；没装 bili 或 bili 未启用时不需要它。

---

## 三个示例（共用同一角色 Nova，仅增量文件）

| 目录 | 多了什么 | 证明什么 |
| --- | --- | --- |
| [`examples/01-persona-only/`](examples/01-persona-only/) | 无 provider | 纯 persona + handoff 即可唤醒 |
| [`examples/02-local-jsonl/`](examples/02-local-jsonl/) | `providers.json` + `memory/local-memory.jsonl` | 内置 local JSONL 记忆可召回、可 `remember` 追加写入 |
| [`examples/03-agent-memory-mcp/`](examples/03-agent-memory-mcp/) | MCP provider 配置（`memory_search` 召回 + `memory_remember` 写入） | 换后端不改身份、不丢人格；需先安装后可真连 |

三个目录的 `identity.json`（含 `uid`）、`persona/`、`handoff.md` **完全相同**；只是记忆后端逐级升级。`02` 与 `03` 带 `wake.json`（`session_start` 包含 `provider`）；`01` 没有 `providers.json` 和 `wake.json`，只注入 persona + handoff。
`02` 开箱即跑（`local` 是内置演示级后端：追加 JSONL + 大小写不敏感子串召回，**没有**向量检索/衰减/并发或多进程写锁）。`03` 是真实 MCP 路径：需先安装 `agent-memory-mcp`（`pip install agent-memory-mcp`，或临时副本里把 `command` 指向 Python 并用 `-m agent_memory_mcp` + `PYTHONPATH`）；配置里的 env 值只允许字面量或 `${IDENTITY_DIR}`，不能引用宿主环境变量。

---

## 核心文件表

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
| `src/version.ts` | 版本单一来源：读 `package.json`（`--version` 与 MCP clientInfo 共用） | v0.2.1 |
| `src/dsh/index.ts` / `dsh/cordis.patch.yml` | DSH host 适配器：生命周期 wake 注入（startup；resume/clear/compact 去重保持；真实 `/compact` 经 `compaction/end` 补注） | v0.2.0 |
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

> 本节是 v0.1.1 的旧版留档。v0.2.0 已接管 `resume` / `clear` / `compact` 生命周期身份保持与真实 `/compact` 的 wake 补注，见上文「DSH 宿主适配器」；`clear` / `compact` 作为 `agent/created` source 目前仍属 DSH 预留。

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
