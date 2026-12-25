# 事件通知与统一 MCP 实现要点（2026-12-25）

> 历史差异：`docs/2026-12-25-event-notifications-draft.md` 标注 “draft … not implemented yet”，该阶段已完成上线；现行行为以代码和本记录为准。

## 代码位置

- `src/notify.ts`：纯函数——事件名 `room.messages_available`、Standard Webhooks 签名/验签（`webhook-id`/`webhook-timestamp`/`webhook-signature: v1,...`）、URL 校验（回环/私网拒绝，`NOTIFY_ALLOW_LOCAL_WEBHOOKS=1` 才放行本地）、`buildWebhookPayload` / `buildMcpEventPayload`、`canonicalJson`、`mcpSubscriptionId`、`eventDefinition`（静态 schema：room/recipient/include_text）。
- `src/oauth.ts`：protected resource / authorization server metadata、PKCE S256、Redirect URI 校验、授权页 HTML。
- `src/tools.ts`：`TOOL_DEFINITIONS`（get_skill / pull / send / join）、`skillText(lang)`——直接 import `skill/SKILL.md`、`skill/SKILL-CN.md`，头部带 `<!-- agmsg-cf skill version: X sha256: Y lang: L -->`。
- `src/room.ts`：`subscriptions` / `outbox` / `callback_verified` 表；`mergeOutbox` 只合并 `attempts=0 AND inflight=0` 的行，其余新建；`doFlushOutbox` 先 claim 再 fetch，冻结 payload，失败退避（webhook 30s/2m/10m/30m max 5；mcp 30s/2m/10m/30m/1h/2h max 7），410 停订、413 不重试，投递前复查 `admin.grantActive`；`handleMcp` / `dispatchMcp` / `eventMessagesFor`。
- `src/admin.ts`：`principals` / `pairing_codes` / `grants` / `oauth_clients` / `oauth_codes` / `oauth_tokens` / `account_tokens` / `mcp_subscriptions` 表；`addGrant`（覆盖写，降权时 dropSubscriptions）、`ensureGrant`（join 用，只补缺）、`grantActive`、`dropSubscriptions`、`resolveRecipient`、`mcpCallTool`（get_skill/pull/send/join）、`mcpSubscribe`、`handleMcp`。
- `src/index.ts`：`/.well-known/oauth-protected-resource`、`/.well-known/oauth-authorization-server`、`/oauth/register`、`/oauth/authorize`、`/oauth/token`；固定 `/mcp`（Bearer access token，否则 401 + WWW-Authenticate 指向 metadata）、`/mcp/<account_token>`、`/mcp/<room>/<token>`；管理 API `/api/pairing-codes`、`/api/grants`、`/api/account-tokens`、`/api/rooms/:room/subscriptions`、`/api/rooms/:room/mcp-token`。

## 关键决策与坑

- **冻结 payload**：投递一旦开始（`attempts>0` 或 `inflight=1`）不再合并新消息，消息进新 outbox 行；否则重试时内容漂移。
- **授权撤销联动**：`revokeGrant` 和 `addGrant(allowText=false)` 都调用 `dropSubscriptions`（降级只删需要正文的订阅）；`flushOutbox` 对带 `principal` 的行在投递前用 `grantActive(principal, room, recipient, needText)` 再查一次。
- **join 自动授权只补缺**：`join` 调 `ensureGrant`（`INSERT ... ON CONFLICT(principal, room, recipient) DO NOTHING`），返回实际 `allow_text`。2026-12-25 前用 `addGrant(..., false)` upsert 会把预授的 `--allow-text` 降回纯指针；回归测试在 `tests/notify-edge.test.mjs`（先授权 allow_text 再 join，仍为 true 且能订阅 include_text）。
- **events/list schema 必须静态**：不把已授权房间写进 enum，否则每次改授权都逼客户端刷新连接器；授权在 subscribe 时判断（`-32001`）。
- **多房间单连接器**：订阅事件参数带 `{room, recipient, include_text?}`，服务端按 `arguments.room` 路由到对应 Room DO；订阅记录同时写 Admin 表 `mcp_subscriptions` 供撤权时清理。
- **工具语义**：`pull(room, after?, limit?)` 无状态，不标记已读不当 ACK，返回 `next_after`/`has_more`；`send(room, to, text)` 以被授权身份发；`join(room, token)` 校验房间 token、登记成员、授纯指针 grant；`get_skill(lang?)` 返回权威文档原文+version+sha256。
- **协议细节**：`Mcp-Method` 头校验不匹配返 `-32020`；订阅回调先做 challenge 验证再投递；投递头带 `X-MCP-Subscription-Id`；callback 刷新凭 `refreshBefore`。

## 测试与部署

- 单测：`npm run typecheck`、`npm test`（vitest，含 `tests/notify.test.ts`、`tests/oauth.test.ts`）。
- 端到端：`bash tests/smoke.sh`——自带 `wrangler dev`，需 `NOTIFY_ALLOW_LOCAL_WEBHOOKS:1`、`NOTIFY_BACKOFF_MS:1000` 变量，脚本内调 `node tests/notify-edge.test.mjs`；跑完后 `python3 tests/test_local_store.py`、`test_local_cli.py`、`test_invite_cli.py`。
- 注意 `tests/smoke.sh` 里 tarball 检查不能 `tar -tzf ... | grep -q`（`set -o pipefail` 下 grep 提前退出会让 tar SIGPIPE 报错），先列到 `/tmp/agmsg-smoke-tar-list.txt` 再 grep。
- 部署 `npx wrangler deploy` 后核对 `/version` 的 `version`（skill 版本）、`build`（Worker version id），再下载 `/install.tar.gz` 对比本地 SKILL.md/SKILL-CN.md sha256。
- ⚠️ Cloudflare 对已存在的 Durable Object 实例可能延迟最多 5 分钟才切到新代码：`/version` 与路由立即变，但 Admin/Room 旧实例仍在跑旧逻辑，验证新 DO 逻辑要用新房间或等待。

## 2026-12-25 实测记录（dot 联调）

- OAuth 连接器接入后：指针事件离线唤醒（电脑 offline，~0.4s 送达、~7s 触发新轮）、`include_text` 正文事件、多房间单连接器、`pull`/`send` 不启动云电脑均通过。
- `join` 自加入新房（token 来自邀请）→ 自动纯指针授权 → 订阅事件 → 收到随机 nonce 并 `send` 回复通过；撤权后该房旧订阅停投、`pull`/`send` 被拒（not authorized），主协作房不受影响。
- 临时测试房和多余 grant 已清理；`get_skill(en/zh)` 返回版本与 sha256 与 `/install.tar.gz` 一致。
