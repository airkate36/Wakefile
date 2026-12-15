## 上次做到哪

- 完成身份层 export/import 的安全边界评审。

## 下一步

- 继续验证 provider 后端的可替换性（local → mcp）。

## 关键决定

- 导出包不含 `memory/` 与 `state/`；导入的 provider 一律不可信。
