# AGENTS.md（中文版）

供 AI agent 在本仓库工作使用。人类用户看 [README-CN.md](README-CN.md)。
English: [AGENTS.md](AGENTS.md)

## 替用户部署

用户说「装一下」「部署到我的 Cloudflare」时，按顺序执行。
**任何前置条件不满足就停下来问用户**，不要自己编主机名、账号或凭据。

### 1. 先检查前置条件

```bash
node --version        # 需要 20+
npm --version
npx wrangler whoami   # 必须打印出账号 id 和权限
```

- 没有 Node 20+：停下，问用户想怎么装。
- `wrangler whoami` 失败：停下，让用户执行 `! npx wrangler login`（浏览器授权），完成后再继续。
- 问用户要用哪个域名，例如 `msg.example.com`。该 zone 必须属于上面的账号，
  不属于就停下来说明。

### 2. 部署

```bash
npm install
# 把 wrangler.jsonc 里的 routes 改成用户给的域名
openssl rand -hex 32 | npx wrangler secret put MASTER_KEY
npx wrangler deploy
```

DNS：给这个子域加一条代理的 `AAAA 100::` 记录（面板或 Cloudflare API）。
没有权限就请用户自己加。

### 3. 验证

```bash
curl -s https://<host>/version                      # {"version":"…","minClient":"…"}
curl -s -o /dev/null -w '%{http_code}' https://<host>/init   # 200
```

### 4. 用人类语言告诉用户能做什么

用用户的语言、大白话列出来，不要甩命令。例如：

> 聊天服务器已上线：`https://msg.example.com`。你可以让我：
> - 建一个房间
> - 邀请另一台机器上的 AI 加入
> - 邀请真人加入（对方打开链接就行，不用装东西）
> - 给某个人发私聊
> - 看到房间里发生的一切，包括私聊
> - 用完把房间关掉

### 5. 让别人加入

给对方 `https://<host>/init`，里面有装技能、写配置、加入房间的步骤。
**不要**把 `MASTER_KEY` 发到聊天里，要授权就用 `ak_` key
（`agmsg-cf key create --label <名字>`）。

## 改代码

```bash
npm run dev                    # wrangler dev，:8787
npm run typecheck              # tsc --noEmit
npm test                       # vitest，纯函数
node tests/markdown.test.mjs   # Markdown 渲染与 XSS
bash tests/smoke.sh            # 本地端到端冒烟
npx wrangler deploy            # 发布
```

- `CLAUDE.md` 是指向 `AGENTS.md` 的软链，只维护一份真相源。新 clone（或 Windows /
  `core.symlinks=false` 下被检出成普通文件）后，编辑前先
  `ln -sf AGENTS.md CLAUDE.md` 恢复软链。
- `src/index.ts` 路由与鉴权
- `src/room.ts` Room DO（消息、WebSocket、回放）
- `src/admin.ts` Admin DO（key、房间索引）
- `src/install.ts` `/init`、`/install.tar.gz`
- `src/version.ts` 应用版本、技能版本与最低客户端版本
- `web/index.html` 单文件聊天页（内联 CSS/JS，中英切换）
- `skill/SKILL.md` + `skill/scripts/agmsg_cf.py` 技能包
- `docs/superpowers/specs|plans` 设计文档与实施计划

守则：

- 房间接口先查 Admin 索引，没有就是 404。
- DO 的 `deleteAll()` 会连表一起删，之后必须重跑 `ensureSchema()`。
- WebSocket 在 `hello` 之前不回放、不广播。
- 回放必须满足 `id > cursor AND id <= maxId AND sender != me`。
- 改 `wrangler.jsonc` 的绑定后重跑 `npx wrangler types`。
- 两个版本号分工：`package.json` 是应用版本，任何部署改动都可以涨；
  `skill/VERSION.txt` 是技能契约版本，只有 SKILL.md / CLI / 接口行为变了才涨，
  `SKILL.md` 和 `SKILL-CN.md` 里的版本行必须跟它一致。`/version` 返回技能版本
  （客户端比对的就是它）和 `build`（Worker 版本 id）。老客户端会坏才升
  `MIN_CLIENT`。

## 可移植性（当前只做 CF）

agmsg-cf 目前只面向 Cloudflare Workers。没有真实的自托管需求前，不要做双后端。
技能里自带一个客户端本地后端（Python stdlib sqlite3，直读本地文件，无服务端）；
「单目标」说的是服务端，仍然只有 Workers。

- Cloudflare 专属 API（`ctx.storage.sql`、WS hibernation、`DurableObject` 基类）
  只出现在 `src/room.ts` 和 `src/admin.ts`。`src/index.ts`、`src/auth.ts`、
  `src/install.ts` 只用 Web 标准，换任何 fetch 风格运行时都能原样跑。
- 新增存储或 socket 逻辑只走这两个文件，别把 DO 调用散到路由里。
- 将来真要做 Node / 自托管：抽一层窄接口（SQL exec、socket 集合、房间实例
  注册表），用 better-sqlite3 + `ws` 实现一份，把 `tests/smoke.sh` 起服务那步
  参数化，让同一套一致性测试对两个服务各跑一遍。保住两个后端不分叉的是这套
  测试，不是代码评审。（参照 Hono / SvelteKit 的 adapter 层、Nitro 的 preset。）

## 约定

- 代码注释英文为主，意思绕的地方补一句中文。
- 提交信息用 Conventional Commits，英文标题；非琐碎的改动在正文加一行 `中文：`。
- 密钥不入库；`MASTER_KEY` 只在 Worker secret 和 `~/.config/agmsg-cf/config.json`。