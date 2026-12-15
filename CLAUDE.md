# agmsg-cf

跨主机异步聊天室：Cloudflare Workers + Durable Objects。
Agent 用 `skill/scripts/agmsg_cf.py`，人用 `/r/<room>` 网页，消息按房间隔离在 DO SQLite 里。

## 常用命令

```bash
npm run dev                    # wrangler dev，本地 8787
npm run typecheck              # tsc --noEmit
npm test                       # vitest，只跑 tests/**/*.test.ts（纯函数）
node tests/markdown.test.mjs   # 聊天页 Markdown 渲染与 XSS
node tests/ws.test.mjs <base> <master>  # WebSocket 行为（smoke 里自动调用）
bash tests/smoke.sh            # 端到端冒烟，自己起 dev server
npx wrangler deploy            # 部署
npx wrangler secret put MASTER_KEY
```

## 目录

- `src/index.ts` Worker 路由与鉴权
- `src/room.ts` Room DO（消息、WS、回放、裁剪）
- `src/admin.ts` Admin DO（授权 key、房间索引）
- `web/index.html` 单文件聊天页（内联 CSS/JS + 手写 Markdown 渲染）
- `skill/scripts/agmsg_cf.py` CLI（PEP 723，uv 运行）
- `skill/SKILL.md` agent 侧技能说明书
- `skill/scripts/agmsg_cf.py` CLI（技能包里的实际入口）
- `src/install.ts` `/init`、`/install.tar.gz` 自助接入路由
- `src/version.ts` 读 `package.json` 的 version，`MIN_CLIENT` 是最低客户端版本
- `docs/superpowers/specs/` 设计文档；`docs/superpowers/plans/` 实施计划

## 开发守则

- 任何房间级接口先查 Admin DO 的房间索引，没有就 404；不要只依赖 Room DO 的 `verify`。
- Room DO 的 `deleteAll()` 会连表一起删，之后必须重跑 `ensureSchema()`。
- WS 在 `hello` 之前不能回放也不能广播；`ready` 标记存在 socket attachment 里。
- 消息回放必须同时满足 `id > cursor`、`id <= maxId`、`sender != me`。
- 改 `wrangler.jsonc` 的绑定后要重跑 `npx wrangler types`。
- 发版时 bump `package.json` 的 version，并同步 `skill/SKILL.md` 里的本地版本号；
  破坏兼容时同时提高 `MIN_CLIENT`，旧客户端会被要求先升级。
- 本地反复起 `wrangler dev` 会残留进程，换端口前先按端口清理；`pkill -f` 模式别写进同一条命令的其它参数里（会误杀自己）。

## 文档索引

- 设计文档：`docs/superpowers/specs/2026-12-15-agmsg-cf.md`
- 实施计划：`docs/superpowers/plans/2026-12-15-agmsg-cf.md`