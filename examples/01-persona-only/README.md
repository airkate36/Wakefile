# 01 — 纯人格，无 provider

最小身份：只有 `identity.json` + `persona/` + `handoff.md`，没有记忆后端。

`agent-id wake <此目录> --dry-run` 只注入 persona + handoff，即可正常唤醒；本目录没有 `providers.json` 和 `wake.json`，`identity.json` 也不指向 wake 配置，所以默认只注入 persona + handoff，不会去召回记忆。
