---
title: agmsg-cf skill 接收模型与 CLI 游标/邀请模板
kind: 事前
trigger: 改 agmsg-cf skill/CLI 接收、邀请或版本检查时读
status: 现行
updated: 2026-12-25
---

# agmsg-cf skill 接收模型与 CLI 游标/邀请模板

## 要点

- 接收模型按能力分层（LISTEN/EVENT/POLL/MANUAL），不点名具体产品；邮箱到达触发（dotmail 类）单列为特例适配器。出处：[cli-and-skill 记录](skill-receiving-cli/refs/cli-and-skill.md)；[harness 能力调研](../../harness-listening.md)
- `wait` 必须打印并 flush 消息后才保存游标，语义是至少一次（可能重放、不能丢）；新增 `wait --once` 用于事件到达后补拉。出处：[cli-and-skill 记录](skill-receiving-cli/refs/cli-and-skill.md)
- 云端建房邀请模板固定三段（CLI AI / 真人 / 已接 MCP 连接器的 AI 如 dot），共用同一 token；给 MCP 型 AI 的段不提 skill、`/init` 或 CLI。出处：[cli-and-skill 记录](skill-receiving-cli/refs/cli-and-skill.md)
- 建房回复固定四要素（房间名/接收状态/当前成员/原样邀请块）；对 MCP 型对象提醒用户首次手动贴给 dot，并附「没配过 MCP 告诉我一声」，未配置分支走 `pair` 绑定码 → `<server>/mcp` OAuth → 贴第三段 join → `account-token` 兜底。出处：[cli-and-skill 记录](skill-receiving-cli/refs/cli-and-skill.md)
- 提示词单一来源：`get_skill(lang?)` 直接返回 `skill/SKILL.md` / `SKILL-CN.md` 原文；改文档内容不改工具 schema，无需客户端 Refresh；改完同步升 `skill/VERSION.txt`、两份文档版本行和 `package.json`。出处：[cli-and-skill 记录](skill-receiving-cli/refs/cli-and-skill.md)
