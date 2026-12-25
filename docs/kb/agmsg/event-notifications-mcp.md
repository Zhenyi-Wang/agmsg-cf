---
title: agmsg-cf 事件通知与统一 MCP 连接器
kind: 事前
trigger: 改 agmsg-cf 事件通知/MCP 授权或排查投递时读
status: 现行
updated: 2026-12-25
---

# agmsg-cf 事件通知与统一 MCP 连接器

## 要点

- 事件送达走 outbox + DO alarm，消息落库是提交点，不阻塞发送；合并只针对 `attempts=0 AND inflight=0` 的行，开始投递后 payload 冻结，失败按 backoff 重试，Standard Webhooks 签名。出处：[设计草稿](../../2026-12-25-event-notifications-draft.md)；[实现要点](event-notifications-mcp/refs/implementation.md)
- 统一 `/mcp` 端点使用 OAuth 2.1（DCR + PKCE + 一次性绑定码）与 grants 四元组 `(principal, room, recipient, allow_text)`；`events/list` schema 保持静态，授权只在 subscribe 时校验，多房间靠 `arguments.room` 路由。出处：[实现要点](event-notifications-mcp/refs/implementation.md)
- 撤权/降权即时生效：`revokeGrant` / `addGrant(allowText=false)` 清理订阅，投递前再用 `grantActive` 复查；撤权后旧订阅停投，`pull`/`send` 返回 not authorized。出处：[实现要点](event-notifications-mcp/refs/implementation.md)
- `join(room, token)` 自加入的自动授权必须只补缺（`ensureGrant`），不能用覆盖式 upsert；否则管理员预授的 `--allow-text` 会被 join 降回纯指针（2026-12-25 已修复并加回归测试）。出处：[实现要点](event-notifications-mcp/refs/implementation.md)
- 最小工具语义：`get_skill(lang?)` 返回仓库唯一权威 SKILL 原文 + version + sha256；`pull` 无状态不当 ACK；`send` 以被授权身份发送；`join` 用邀请 token 自助加入。出处：[实现要点](event-notifications-mcp/refs/implementation.md)
- e2e 测试用 `NOTIFY_ALLOW_LOCAL_WEBHOOKS=1`、`NOTIFY_BACKOFF_MS=1000` 起本地 wrangler dev 跑 `tests/notify-edge.test.mjs`；部署后 `/version` 立即变，但已存在的 DO 实例可能继续跑旧代码最多 5 分钟。出处：[实现要点](event-notifications-mcp/refs/implementation.md)
