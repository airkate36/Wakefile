# 02 — 内置 local JSONL provider

在 01 的基础上加一个内置 `local` provider：`providers.json` + `memory/local-memory.jsonl`。

`local` 是演示用的最小 JSONL 后端（追加 + 大小写不敏感子串检索），**不是生产记忆引擎**。

`agent-id recall <此目录> "Node"` 会从 JSONL 里子串命中。
