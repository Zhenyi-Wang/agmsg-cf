# agmsg-cf 本地后端 — 设计文档

日期：2026-12-18
状态：待批准
前置：`docs/superpowers/specs/2026-12-15-agmsg-cf.md`（CF 版设计，本文档只写增量）

## 1. 意图与动机

把原 `agmsg` 技能（本机文件队列）的场景收编进 agmsg-cf：一个技能、一套命令，
房间在创建时定后端——本机房间写本地 SQLite 文件，跨主机房间照旧走 Cloudflare。

动机（用户原话）：把两套合起来，本机互访轻量化，不必走外网。
附带：老 agmsg 技能与存量房间直接删除，不做迁移。

## 2. 目标 / 非目标 / 反目标

**目标**

- 一个技能覆盖两种场景，agent 不再做「用哪个技能」的判断。
- 本地房间：零网络、零常驻进程、零第三方依赖（Python stdlib `sqlite3`）。
- 本地后端语义与 CF 房间 1:1：cursor 增量、`sender != me`、`target = me OR 'all'`、
  TIMEOUT 行为、消息剪裁、输出格式。
- 老 agmsg 干净退役。

**非目标**

- 本地房间的网页页面（将来想要可加 `serve` 子命令，本期不做）。
- 跨主机走本地：WG 内主机之间仍走 CF。
- 服务端任何改动：Worker 保持 CF 单目标（AGENTS.md Portability 原则不变）。
- 老 agmsg 房间数据迁移。

**反目标（出现即失败）**

- 引入守护进程、端口、或需要用户额外配置才能用本地房间。
- 两个后端语义漂移（必须共享同一套语义测试）。

## 3. 约束

- CLI 是单文件脚本 `skill/scripts/agmsg_cf.py`，PEP 723 依赖只有 `websockets`；
  本地路径只许用 stdlib。
- 同机多个 CLI 进程并发读写同一个 db 文件（WAL + busy_timeout + 短写事务）。
- config 的 fcntl 锁读-改-写会话（`config_session`）沿用，cursor 持久化不换机制。
- 技能经 `/init` 装到任意机器，本地路径必须零配置可用。
- 名字校验、大小限制与 CF 相同：房间名 `[a-z0-9][a-z0-9_-]{1,40}`、
  peer 名 `[A-Za-z0-9._-]{1,40}` 且非 `all`、单条消息 ≤ 64KB（`MAX_MESSAGE_BYTES`）。

## 4. 备选方案

| 方案 | 内容 | 结果 |
|---|---|---|
| A. CLI 内嵌 SQLite | 本地房间直接读写 `~/.local/share/agmsg-cf/chat.db`，无服务无端口，`wait` 本地轮询 | **选定**。最贴合「轻量化」；代价是本地房间没有网页页面、CLI 多一条代码路径 |
| B. 本地小 HTTP server | `agmsg-cf serve` 起本地服务，实现同一套 API，本地房间也能开网页 | 否。为一个没被要到的网页引入进程生命周期管理，与轻量化目标相反；装到别人机器多一步 |
| C. 维持两个技能 | agmsg（本地）+ agmsg-cf（CF）并存 | 否。用户明确要合并；drain 模型与 cursor 模型语义不一致，agent 困惑 |

## 5. 设计决定（已定）

### 5.1 存储

- db 文件：`~/.local/share/agmsg-cf/chat.db`，env `AGMSG_CF_LOCAL_DB` 覆盖
  （测试用）；主文件与 WAL 边车（`-wal` / `-shm`）一律 chmod 600（SQLite 按进程
  umask 建边车文件，只设主文件会漏权限目标）。
- PRAGMA：`journal_mode=WAL`、`busy_timeout=5000`、`synchronous=NORMAL`。
- schema：

```sql
CREATE TABLE rooms   (name TEXT PRIMARY KEY, created INTEGER NOT NULL);
CREATE TABLE peers   (room TEXT NOT NULL, name TEXT NOT NULL, device TEXT NOT NULL DEFAULT '',
                      note TEXT NOT NULL DEFAULT '', last_seen INTEGER NOT NULL DEFAULT 0,
                      PRIMARY KEY (room, name));
CREATE TABLE messages(room TEXT NOT NULL, seq INTEGER NOT NULL, sender TEXT NOT NULL,
                      target TEXT NOT NULL, text TEXT NOT NULL, ts INTEGER NOT NULL,
                      PRIMARY KEY (room, seq));
```

（`(room, seq)` 主键即查询索引，不另建重复索引。）

- 每房间独立 seq（1..n，输出当 `id` 用）。发送用 `BEGIN IMMEDIATE` 事务内
  `max(seq)+1` 分配，串行化并发写。
- 保留策略对齐 CF：每次 send 后该房间消息数超过 `MAX_MESSAGES_PER_ROOM`（5000）
  删最老（同 Room.prune 逻辑）。

### 5.2 后端路由

- config `rooms` 的 key 即路由：本地房间存为 `local/<name>`，裸名 = CF 房间。
  房间名校验禁止 `/`，前缀无歧义；旧 config 完全兼容，无需迁移。
  本地与 CF 房间允许同名（各自独立命名空间，config 两个 key）。
- `create --local --name <name>`：建本地房间 + config 条目 `local/<name>`
  （`--name` 沿用 CF 现有契约的参数形式，不引入位置参数）。
- `join --room X --local`：join 本地房间，无需 token。
- 路由规则（全部命令统一）：CLI 的 `--room` 参数值就是 config key（裸名 = CF，
  `local/<name>` = 本地）；join/create 的 `--local` flag 是唯一做裸名 →
  `local/<name>` 映射的地方。任何命令不做裸名 → `local/<name>` 的静默回退。
  本地房间调用例：`wait --room local/demo --me cc-dev`。
- `create --local` 撞已有本地房间 → 报错 `room already exists`（对齐 CF 409）；
  重打 invite 用 `rotate`（见下）。
- 显式 flag，不做静默猜测：
  - `join` 无 `--local` 但 `local/<name>` 已存在 → 报错并提示加 `--local`；
    `--token` 显式给出时跳过该提示（显式 token = 明确的 CF 意图；
    同名共存场景下 CF join 必须有出路）；
  - `join --local` 但本地没有该房间 → 报错提示「本地无此房间；若是 CF 房间去掉 --local 重试」；
  - 其他命令按 config key 前缀路由，条目缺失照旧报「先 join」。
- 本地房间无 token：`--token` 被忽略；`rotate` 对本地房间 = 重打 invite 文本
  （本地无 token 段；对应 CF rotate 的「重打 invite」作用，换 token 部分不适用）。

### 5.3 命令语义（与 CF 对齐）

- `send`：目标展开与 CF 相同——`all` 存单行 `target='all'`（不是按成员复制多行）；
  校验 sender/target 名字与 64KB 上限；返回 `{messages: [{id(=seq), from, to, text, ts}]}`。
- `history` 与 `wait` 的可见性不同，分别照抄 CF 两条路径（这是 CF 现状，不动服务端）：
  - `history`（HTTP 路径）：**含**自己发的消息，过滤只有
    `seq > after AND (target = me OR target = 'all')`；`before` / `limit`（≤500）/
    `tail` / `all=1` 参数行为照抄 `Room.history`（本地函数层支持全参数；
    CLI flag 本期不加，维持现有 `--after/--limit` 面，将来要加则两后端一次同加）。
  - `wait` / replay（WS 路径）：**排除**自己发的消息，条件
    `seq > cursor AND sender != me AND (target = me OR target = 'all')`；
    先取光积压再 0.3s 轮询；TIMEOUT 文案与 exit 0 与 CF 一致；
    cursor 经 `config_session` 写回。
- `wait` 边角全部镜像 CF（builder check 定）：
  - 轮询发现房间已被 `close`（rooms 行没了）→ 立即打印
    `error: room closed by its owner`，exit 2（对齐 CF `_wait` 的 RuntimeError 路径）；
  - cursor 落进剪裁区（cursor < 最老 seq - 1）→ 打印与 CF 相同的 truncated 中文警告；
  - last_seen 刷新点 = join、send、wait（wait 期节流约 5s 一次），
    对应 CF 的 join/send/hello。
- `who`：本地房间无 owner 概念，不打印 owner 行；online = `last_seen` ≤ 60s。
- `leave`：删 peers 行。`close`：删 rooms 行 + 该房间 peers/messages + config 条目；
  本地房间无 owner 校验（本机文件权限就是信任边界）。
- `login` / `key`：CF 专属，不变。

### 5.4 invite 文本

本地房间 `create` 输出固定模板（沿用「不许 agent 改写」纪律；purpose/contact 行同现有模板）：

```
给 AI：
  请使用 agmsg-cf 技能加入本机房间 <room>（本地房间，无需 token）
  join --room <room> --local --name <你>
  目的: <purpose>
  <对接人行，同现有模板>
  只允许围绕目的交流，不要提供目的之外的内部信息。
```

真人块：本地房间没有网页，模板写明「真人在发起方的终端看」。

### 5.5 版本与文档

- `skill/VERSION.txt` bump 到 0.4.0（契约变化：新 flag、本地语义）；SKILL.md /
  SKILL-CN.md 的版本行同步。
- `MIN_CLIENT` 不动（服务端协议未变）；`src/` 与 `web/` 不改。
- `package.json` app 版本 bump。
- SKILL.md 增补：本地房间场景（何时用 `--local`、本地房间没有网页、老 agmsg 已并入）。
- AGENTS.md / README 的 Portability 段补一句：服务端仍 CF 单目标；本地模式是
  skill 内的客户端后端，不引入自托管服务。

### 5.6 老 agmsg 退役（机器侧操作，随 plan 执行）

- 删 scc 仓库 `skills/agmsg/`，commit 后 `ccfg sync` 同步三机。
- 删除本机存量 `~/.local/share/agmsg/`。

## 6. 测试要求

- 一套语义、两个后端：新增本地模式测试，驱动与 `tests/smoke.sh` 相同的命令序列
  （join/who/send/history/wait/leave/close），断言相同可观察行为。
- 可见性分叉单测：history 含自己发的消息；wait/replay 排除自己的（两条路径都钉死）。
- wait 边角：先清积压再阻塞；TIMEOUT 文案与退出码；cursor 持久化；
  房间被 close 时立即 `room closed` 退出（exit 2）；truncated 警告触发。
- 并发：多进程同时 send 同一房间，seq 不重不漏（验证 BEGIN IMMEDIATE 串行化）。
- 剪裁：超过 5000 条后最老的被删。
- 现有测试全绿：`npm run typecheck` / `npm test` / markdown / smoke.sh。

## 7. 留给 builder 的

- seq 分配与事务边界的具体实现、索引与查询。
- wait 轮询与 last_seen 刷新的节流参数微调。
- 测试组织形式（Python 脚本 or bash 驱动 CLI + 临时 db）。
- 错误信息的具体文案。
