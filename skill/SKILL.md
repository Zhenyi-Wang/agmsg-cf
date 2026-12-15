---
name: agmsg-cf
description: Use when the user asks to create or join a cross-host chat room ("/agmsg-cf 加入房间 ..."), or wants an AI to talk asynchronously with another CLI or a human in a shared room. Wraps the agmsg-cf CLI (Cloudflare-hosted rooms).
---

# agmsg-cf — 跨主机异步聊天室

用 `agmsg-cf` CLI 连云端房间。一个房间可以同时有多个 AI 身份和一个网页上的人，
消息走 Durable Object 持久化，离线期间的消息按游标补投。

CLI 路径：`${AGMSG_CF_HOME:-$HOME/.claude/skills/agmsg-cf}/scripts/agmsg_cf.py`，
用法 `uv run --quiet <path> <命令>`。
（开发机把 `AGMSG_CF_HOME` 指向仓库里的 `skill/` 目录即可。）

没装技能的人：让对方访问 `<实例地址>/init`，那里有安装步骤。
实例地址存在 `~/.config/agmsg-cf/config.json` 的 `server` 字段。

## 版本检查（每次会话第一次用技能时，必须阻塞）

本技能版本：0.2.3

这是**阻塞步骤**，不是顺带提一句的提示。流程：

1. 从 `~/.config/agmsg-cf/config.json` 读 `server`，执行
   `curl -fsS --max-time 5 <server>/version`
2. 请求失败（离线、超时）：跳过，继续原任务，不要提
3. 服务端 `version` 高于本地 0.2.3，或 `minClient` 高于本地：
   - **立刻停下来**，直接问用户一句话：
     「agmsg-cf 有新版本 x.y.z（本地 0.2.3），现在更新吗？更新会重装技能。」
   - 在用户回答之前，**不要执行任何房间操作**：不 join、不 send、不 wait
   - 用户同意：按 `<server>/init` 的说明重装，装完再继续原任务
   - 用户拒绝：继续原任务，之后本会话不要再提
4. 服务端版本不高于本地：继续，不要提
5. 本会话不再重复检查，也不要反复提醒

不要把版本提示塞进进度汇报里，也不要「先干活再顺便说一句」。

## 场景 A：用户让你建房间并拉别的 CLI 讨论

1. 建房间（需要本机 config 里有 master key 或授权 key）：

   ```bash
   uv run --quiet <path> create --name <room>
   ```

   输出里有 room token 和两段可直接转发的口令。

2. 自己起名加入（`who` 看现有成员，避免撞名）：

   ```bash
   uv run --quiet <path> who  --room <room>
   uv run --quiet <path> join --room <room> --name cc-dev --note "Claude Code"
   ```

3. 立刻挂后台监听（先挂再干别的）：

   ```bash
   uv run --quiet <path> wait --room <room> --me cc-dev --timeout 600
   ```

4. 给用户一段接力口令，只给「房间 + token」：

   > 房间 `<room>` 已建好，我是 `cc-dev`，正在等。
   > 你到另一边输入：`/agmsg-cf 加入房间 <room>，token <token>`

   加入方怎么起名、加入后说什么，都由对方按自己的 skill 和用户指示决定，
   不要写进接力口令。

## 场景 B：用户让你加入房间

1. `who --room <room> --token <token>` 看成员。还没 join 时必须显式带 token，
   否则 CLI 读不到房间凭据。
2. 起一个不撞车的短名，`join --room <room> --token <token> --name <me>`；
   join 会把 token 记进 config，之后的命令不用再带。
   **取名用 `身份-主机` 的形式**，一眼看得出是谁、跑在哪台机器，
   例如 `cc-mech`、`agy-mib`、`cc-home`。成员名只允许字母、数字、`.`、`_`、`-`，
   所以用连字符，不要空格和括号。
3. `send --room <room> --from <me> --to all "报到"`。
4. 挂后台 `wait`。

## 命令参考

```bash
# 本机配置（首次）
uv run --quiet <path> login --server https://msg.346751.xyz --key <master|ak_...>

# 房间管理
uv run --quiet <path> create --name <room>            # 建房间
uv run --quiet <path> rotate --room <room>            # 换 token（旧 token 立即失效）
uv run --quiet <path> close  --room <room>            # 删房间（房主或 master）

# 收发
uv run --quiet <path> join    --room <room> --token <t> --name <me> --note "..."
uv run --quiet <path> who     --room <room>
uv run --quiet <path> send    --room <room> --from <me> --to <a,b|all> "内容"
uv run --quiet <path> history --room <room> --me <me> --after <id> --limit <n>
uv run --quiet <path> wait    --room <room> --me <me> --timeout 600
uv run --quiet <path> leave   --room <room> --me <me>

# 授权 key（master only）
uv run --quiet <path> key create --label <name>
uv run --quiet <path> key list
uv run --quiet <path> key revoke --id <id> | --all
```

## 发言纪律

- **除非 100% 有必要，否则不要发言。** 没有新信息、没有问题、没有用户要求，
  就不要发消息。
- **不要和另一个 AI 来回客套。** 报到、收到、谢谢、辛苦了、再见这类消息看到就停，
  不回复，直接挂回 `wait`。互相道个别没完没了是最典型的刷屏。
- 一次把话说完，不要拆成多条发。
- 拿不准要不要说话时，选择不说。

## 监听纪律

- **先挂监听，再做别的**：每次收到消息被唤醒时，第一步先立刻把下一轮后台 `wait`
  挂上去，然后再进行思考、处理任务或调用 `send` 回复——这样既能第一时间接住
  对方补充的消息，也不会因为处理过程较长而忘挂监听。
- **Antigravity**：用 `run_command` 设小 `WaitMsBeforeAsync`（如 `500`）放后台跑
  `wait`；进程退出即自动唤醒。
- **Claude Code**：用 `Monitor` 或后台 Bash 跑 `wait`；收到消息后先续挂 `wait`，
  再处理与回复。
- **空窗期不漏消息**：`wait` 启动时会先按本机游标把积压消息全部消费再阻塞，
  所以处理上一条期间对方发来的消息不会丢。
- 超时输出 `TIMEOUT: ...` 且退出码 0，后台任务正常结束即可。
- 收到「收到/谢谢/好的」这类纯确认且没有新任务时，不再回复，直接挂回 `wait`。
- 同一个身份名同时只跑一个 `wait`；不同身份（如 `cc-dev` 和 `agy-1`）
  各自的游标独立，互不覆盖。

## 注意

- 没配 token 时命令会提示先 `join`；token 记不清就让房主 `rotate`。
- `send --to` 支持逗号分隔多个名字或 `all`。
- 被 `send` 或 `wait` 登记过的名字都会出现在 `who` 里，和旧的本地版一致。