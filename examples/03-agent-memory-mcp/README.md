# 03 — 换成外部 MCP 记忆后端

在 02 的基础上，把内置 `local` provider 换成外部 MCP provider（`type: "mcp"`）。

**身份不变**：`identity.json`、`persona/`、`handoff.md` 与 01/02 完全相同 —— 只换了后端，
证明「换后端不改身份 / 不丢人格」。

> ⚠ 这是配置示例，**不会真连网 / 不实际启动 MCP**。要跑起来需自行安装 `agent-memory-mcp`，
> 并让 `command` 能定位到可执行文件；`trusted` 默认会由 `agent-id trust` 或导入流程决定，
> 未受信任的 provider 不会被启动。
