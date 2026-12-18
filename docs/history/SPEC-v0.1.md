> 历史存档（v0.1 早期设计），不代表当前实现；当前设计见 ../设计思路.md。

# agent-identity

> 状态：v0.1 构想稿（2026-12-15）  
> 位置：`C:\work\projects\agent-identity\SPEC-v0.1.md`
> 本项目独立于 `beta`（青岚）；青岚暂搁置，不改其代码与数据。

## 0. 一句话

一只 AI 助手的**身份卡 + 人格积木 + 极简唤醒 + 可替换记忆后端**。

身份是主体；人格是它说话做事的样子；记忆是它经历过的事；唤醒是在合适的时机把对应部分的记录带回来。身份不存记忆，但它决定这段记忆属于谁；记忆不存身份，但它记着这个身份发生过什么。

## 1. 缘起与定调

用户最初的想法：

> “把它拆成一个新的项目，既能和 agent-memory-mcp 或者这之类的东西联动，也能独立使用，相当于把身份层、记忆层、provider 层拆开。”

随后定调：

> “我们的记忆 MCP 就属于配件了，主体应该落到这个未诞生的身份项目。”

以及：

> “唤醒也可以做，但做简单一些甚至极致简洁，可扩展性很高，作为一个钩子来钓鱼，让用户看了之后心痒痒的就想做一些改造。”

因此分工明确：

- **`agent-identity`（主体）**：身份卡、人格叠加、唤醒时机、会话内身份锁定、provider 适配、导出。
- **`agent-memory-mcp`（第一个官方配件）**：负责记忆的存储与检索；保持独立可用，不被身份项目吞并。
- **宿主（DSH、其他 harness、CLI）**：身体与入口；换模型、换界面，不改变身份。
- **其他 memory provider**：可替换后端；身份层只规定接口，不规定存储实现。

## 2. 设计原则

1. **文件优先，核心很小**：一个目录就是一份身份。必需文件只有一个，其他能力按需添加。
2. **开箱可用，扩展按需**：没有 provider 也能只用身份和人格；加一个文件/字段就多一项能力。
3. **身份与记忆解耦**：身份层不实现 SQLite、向量、卷宗、摘要；这些全部留给 provider。
4. **人格可导入、可替换、可叠加**：别人的 persona/soul 先按原始文件导入，不强行改写语义。
5. **唤醒是 hook，不是第二个 Agent**：只决定“什么时候、读什么、最多带多少”，不做自主循环。
6. **先预览，再注入**：`wake --dry-run` 必须显示真实注入文本；同一输入下 dry-run 与实际注入一致。
7. **本地优先、安全默认**：不把 token 放在身份卡；不自动执行导入包里的脚本；provider 失败降级为只有人格/交接。
8. **身份锁定**：一条会话选定 identity 后，不允许中途切到另一个 identity；要换身份，新开会话。

## 3. 核心概念

### 3.1 Identity：身份锚点

- 代表“我是谁、这段会话属于谁、哪些记忆属于谁”。
- 有稳定 `id`、显示名、可选描述和人格/唤醒/provider 配置。
- 新会话选定 identity 后锁定；不因模型、客户端、工具变化而改变。
- 不是用户账号，也不是平台租户；v0.1 是单用户的本地身份卡。

### 3.2 Persona：人格

- 一组按顺序拼接的 Markdown 片段，例如：
  - `persona/00-base.md`（基本设定）
  - `persona/10-tone.md`（语气）
  - `persona/20-relationship.md`（关系与边界）
- 换人格不换身份，也不改变 identity 对应的记忆。
- 可导入的外部人格先作为原始文本保存（DSH preset 提示词、AnyFS soul 文件、Letta 风格 block 等），不承诺语义等价。
- v0.1 只支持“文本拼接 + 顺序 + 字符预算”，不做人格 DSL。

### 3.3 Handoff：交接

- 可选的 `handoff.md`：上次做到哪、未闭合事项、关键决定、下一步。
- 不是另一个记忆库；是一份人可读、可手改的接力条。
- 默认放在身份目录中；`wake` 会按预算注入。
- 这是“轻量连续性”的入口：写几行就有用，不写也不会报错。

### 3.4 Provider：记忆后端

身份层只要求最小的 provider 能力，记忆怎么存、怎么检、怎么删由 provider 自己决定。

v0.1 接口（概念；语言无关）：

```ts
type MemoryItem = { id?: string; text: string; [key: string]: unknown };

interface MemoryProvider {
  // 可选：会话开始时直接返回一段 wake 文本
  wake?(identity: Identity, context: WakeContext): Promise<string | null>;

  // 必需：按 query 返回相关记忆
  recall(identity: Identity, query: string, opts?: { limit?: number }): Promise<MemoryItem[]>;

  // 可写 provider 才需要
  remember?(identity: Identity, item: MemoryItem): Promise<{ id?: string } | void>;
}
```

- `recall` 是 v0.1 唯一必需的 provider 方法。
- 没有 `wake` 的 provider 由身份层按 `seed_query` 调 `recall` 拼记忆块。
- 没有 `remember` 的 provider 可只读使用。
- 存储、衰减、去重、归档、取代链、向量检索都属于 provider，不属于身份层。
- v0.1 的身份目录默认把 provider 数据放在 `memory/`，不写进 `identity.json`。

### 3.5 Wake：唤醒

一个极简的“何时带什么回来”的规则文件。默认无需配置就能工作：

- 默认事件：`session_start`
- 默认行为：读到 `persona/` 就注入人格；有 `handoff.md` 就注入交接；没有就不写。
- `providers.json` 存在且配置了默认 provider 时，可按 `wake` 或 `seed_query` 取一小段记忆。
- 其他事件（`after_compaction`、`first_turn`）由宿主显式启用；默认不开启，以免产生多余注入。
- 每次 wake：
  1. 解析 identity + session（若有）；
  2. 检查 session 锁定；
  3. 按固定顺序收集 `persona → handoff → provider`；
  4. 按 `max_chars` 截断并标注 `[truncated]`；
  5. 返回一段纯 Markdown 文本。
- 失败策略：provider 报错/超时 → 记录 warning，继续返回已有的人格与交接；`--strict` 模式可改为非零退出。
- 不写常驻进程、不写定时器、不做自动反思循环。

## 4. 目录与数据格式

### 4.1 身份目录

```text
my-identity/
  identity.json      # 必需
  persona/           # 可选；按文件名排序拼接
    00-base.md
    10-tone.md
  wake.json          # 可选；缺省用默认规则
  providers.json     # 可选；缺省无 provider
  handoff.md         # 可选
  skills/            # 可选；只读技能文档，不执行
  memory/            # 可选；provider 自己的数据
```

只有 `identity.json` 必需。缺少其他文件时，使用默认行为，不报错。

### 4.2 `identity.json`

最小例子：

```json
{
  "schema": 1,
  "id": "shian",
  "name": "青岚",
  "persona": ["persona/00-base.md"],
  "wake": "wake.json",
  "providers": "providers.json"
}
```

字段说明：

| 字段 | 必需 | 说明 |
|---|---|---|
| `schema` | 是 | 当前为 `1` |
| `id` | 是 | 稳定 slug，用作会话锁定和 provider 命名空间 |
| `name` | 是 | 显示名 |
| `description` | 否 | 一句话用途，也可作 `seed_query` 缺省值 |
| `persona` | 否 | 人格文件数组；缺省读取 `persona/*.md` 按文件名排序 |
| `wake` | 否 | wake 配置路径；缺省用内置规则 |
| `providers` | 否 | provider 配置路径；缺省没有 provider |
| `handoff` | 否 | 交接文件路径；缺省 `handoff.md` |
| `created_at` | 否 | ISO 日期 |
| `memory.scope` | 否 | 预留 `private` / `shared`；v0.1 不实现共享权限 |

### 4.3 `wake.json`

```json
{
  "schema": 1,
  "defaults": {
    "max_chars": 700,
    "on_error": "degrade"
  },
  "events": {
    "session_start": {
      "include": ["persona", "handoff", "provider.wake"],
      "max_chars": 900
    }
  }
}
```

规则：

- `events` 里没写的事件视为关闭。
- `include` 中用 `provider.wake` 表示调用 provider 的 `wake`；没有则按 `seed_query` 调 `recall`（若配置了 provider）。
- 默认 `session_start` 只带 `persona + handoff`；用户不写 `wake.json` 也能用。
- `first_turn` 和 `after_compaction` 是预留事件，宿主 adapter 可以显式打开；v0.1 核心 CLI 先实现 `wake`（session_start 语义）和 `recall`（按 query 取记忆），其余事件在适配器层调用同一批 API。
- `max_chars` 包含注入文本的正文，按 Unicode 字符计数；实际超限必须真截断，并有测试覆盖。

### 4.4 `providers.json`

```json
{
  "schema": 1,
  "default": "local",
  "providers": {
    "local": {
      "type": "local",
      "data_dir": "memory"
    },
    "agent-memory": {
      "type": "mcp",
      "command": "agent-memory-mcp",
      "args": [],
      "env": {
        "AGENT_MEMORY_HOME": "${IDENTITY_DIR}/memory/agent-memory"
      },
      "tools": {
        "recall": "memory_search",
        "remember": "memory_remember"
      }
    }
  }
}
```

规则：

- `type: "local"` 是内置的最小演示 provider（JSONL 追加 + 子串检索），不承担生产级记忆；正式记忆使用 `agent-memory-mcp` 或别的 MCP。
- `type: "mcp"` 只使用 MCP stdio：`initialize → tools/list → tools/call`。`command/args/env` 写连接方式，`tools` 写工具名映射。
- `env` 支持 `${IDENTITY_DIR}` 这样的路径变量；token 不写进身份目录，引用宿主环境变量即可。
- 一个身份可以只配置一个默认 provider；provider 切换不影响身份 id 与人格。
- provider 失败/超时：默认降级为无记忆并给出 warning，不阻塞 persona 注入。
- 导入识别：provider 不要求实现“导入历史”；那是特定适配器/脚本的事，v0.1 不承诺。

### 4.5 会话锁定（adapter 约定）

- 会话第一次选定 identity 时，记录 `session_id → identity_id`，此后不可变。
- 核心 CLI 可用 `--state-dir` 下的 `sessions.json` 模拟；宿主 adapter 可自己保存该映射。
- 同一 session 换成另一个 identity：返回 `SESSION_IDENTITY_LOCKED`，不注入、不写记忆。
- 要换身份：新开会话；不能在会话中途切换。

## 5. 命令面（v0.1 最小集）

```text
identity init <name>            # 创建一个最小身份目录
identity list                   # 列出本地身份
identity show <id>              # 看身份卡和折叠后的人格/配置
identity wake <id> [--dry-run]  # 生成会话开始时的唤醒块
identity recall <id> "query"    # 手动看 provider 会返回什么
identity export <id>            # 导出身份包（v0.1 不含记忆数据）
identity import <path>          # 导入身份包
```

约定：

- `wake` 默认输出纯文本；`--json` 可输出 `{identity_id, text, sources, warnings}`。
- `--dry-run` 不写会话状态、不调用写入型 provider；输出与真实 wake 的文本一致。
- 没有 provider 时 `recall` 返回空列表并提示“未配置 provider”，不是错误。
- 身份 id 在本地唯一；导出包带 manifest 与校验和，导入时不执行任何脚本。

## 6. 借鉴清单

只借“让钩子成立”的部分，不借重平台。

| 来源 | 借什么 | 不借什么 |
|---|---|---|
| [DuduLove Memory](https://github.com/VITASID57/dudulove-memory#readme) | Resident 作为固定记忆身份；入口只是 surface；优先从凭据/会话解析身份 | 中央服务、复杂记忆治理 |
| [Mnemos](https://github.com/Riley-Coyote/mnemos-mcp#readme) | 会话开始/压缩后唤醒；按 identity 共享记忆 | 常驻调度、衰减/反思引擎 |
| [Letta](https://github.com/letta-ai/letta) | persona/memory blocks 的可编辑、可叠加思路 | 整个 Agent 平台 |
| [Portable Memory](https://pypi.org/project/portable-memory/) | 可迁移包、manifest、校验和、删除传播的思路 | 完整存储引擎 |
| [ContinuityOS](https://pypi.org/project/continuityos/) | `handoff`、checkpoint/open loops、dry-run 预览 | 导入所有聊天历史、完整 continuity 状态机 |
| [AnyFS](https://pypi.org/project/anyfs/) | 可搬运的 personal 目录（soul/memory/skills） | DID 密码学、跨 harness 迁移平台 |
| [Mem0](https://github.com/mem0ai/mem0) / [memgres](https://pypi.org/project/memgres/) | `user/agent/app/session`、namespace/scope 的词汇 | v0.1 就做多租户与权限 |
| [Orreth](https://github.com/iotlodge/orreth#readme) | 身份先于进程、签名记忆的概念 | kernel、平台级实现 |

## 7. v0.1 做什么、不做什么

### 7.1 v0.1 范围

- 规格文档 + 最小 CLI + 三个例子：
  1. 纯人格、无 provider；
  2. 内置 local-jsonl provider；
  3. `agent-memory-mcp` MCP provider（只读/召回演示即可）。
- 身份卡、人格 blocks、默认 wake、dry-run、会话锁、provider 接口、身份包导出/导入。
- 所有“描述里承诺的限制”都有测试：`max_chars`、缺省行为、失败降级、锁冲突、不同 identity 隔离。

### 7.2 v0.1 明确不做

- 不改 DSH 新会话界面；不承诺 DSH 集成（那是 adapter 层，另阶段）。
- 不实现完整记忆引擎、向量检索、自动反思、衰减、卷宗。
- 不做 multi-user / 租户 / 权限；不实现加密、DID、签名。
- 不做 fork/branch、历史导入、定时任务、网络服务。
- 不自动执行身份包里携带的脚本。

### 7.3 技术选型建议

规格与语言无关；参考实现建议 **Node/TypeScript**：

- 最终主要宿主 DSH 是 Node/TS，核心放 TS 可少一层运行时，也方便未来打包成 DSH 插件；
- CLI 用 Node 直接跑；
- `agent-memory-mcp` 保持 Python 服务，通过 MCP stdio 连接，不改它的代码。

此项为建议，开工前可最终拍板。

## 8. v0.1 验收判据

1. `identity init demo` 生成最小身份目录；`identity wake demo --dry-run` 只凭人格输出成功，不依赖网络/provider。
2. 有 `handoff.md` 时 wake 包含交接；没有时优雅忽略。
3. `max_chars` 超限时实际截断；dry-run 和真实 wake 文本一致。
4. provider 失败时默认返回 persona/handoff + warning；`--strict` 返回非零。
5. 同一 session 第一次 wake 选 A，第二次选 B → `SESSION_IDENTITY_LOCKED`。
6. 两个 identity 各自 provider 数据隔离；换 persona 不改变 identity 的记忆。
7. `identity export/import` 往返后，`id/name/persona/wake` 不丢；不执行包中任何可执行内容。
8. 所有承诺的预算/锁/降级行为都有自动化测试。

## 9. 待拍板的问题

1. 参考实现用 Node/TypeScript 还是 Python？（建议 Node/TS，见 §7.3）
2. `local` provider 是否内置为 JSONL 演示，还是只放 examples？（本文建议内置最小版，明确标注“非生产记忆引擎”）
3. MCP provider 在 v0.1 做到“真实调用 agent-memory-mcp”，还是只做接口与 fixture？（建议先做真实 stdio 的最小子集；若工期紧可后移）

## 10. 一页结论

这个项目不是“再做一个记忆库”，而是一个**可替换、可预览、可改造的身份层**：

- 身份卡负责“谁”；
- 人格块负责“怎么说话”；
- 唤醒规则负责“什么时候把谁带回来”；
- provider 负责“记忆怎么存”；
- 导出包负责“换环境还能带走”。

目标是让用户看到后不需要读源码，就能加一个文件、改一行配置，把它变成自己的。
