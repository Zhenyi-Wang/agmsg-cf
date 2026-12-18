# agmsg-cf 本地后端实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** agmsg-cf CLI 增加本地 SQLite 后端：本机房间零网络零进程零依赖，跨主机房间照旧走 CF，一个技能两种房间。

**Architecture:** 单文件 CLI 内嵌 `LocalStore`（stdlib `sqlite3`，WAL，`BEGIN IMMEDIATE` 串行化每房间 seq）。config `rooms` 的 key 即路由：裸名 = CF 房间，`local/<name>` = 本地房间，无静默回退。本地语义逐条镜像 `src/room.ts` 的两条可见性路径：`history` 含自己发的消息、`wait`/replay 排除自己的。

**Tech Stack:** Python stdlib（sqlite3 / unittest / multiprocessing，CLI 无新增第三方依赖）；现有 vitest / smoke.sh 不动结构。

**Spec:** `docs/superpowers/specs/2026-12-18-local-backend-design.md`

## Global Constraints

- 单文件约束：本地后端代码全部进 `skill/scripts/agmsg_cf.py`（PEP 723 单脚本分发），不拆模块、不加第三方依赖。
- `src/`、`web/` 不改；`MIN_CLIENT` 不动；Worker 零改动。
- 名字校验与 CF `src/auth.ts` 相同：房间裸名 `^[a-z0-9][a-z0-9_-]{1,40}$`；peer 名 `^[A-Za-z0-9._-]{1,40}$` 且 ≠ `all`。
- 限制与 CF 相同：单条消息 UTF-8 ≤ 65536 字节；每房间保留 ≤ 5000 条（超出删最老）；history 单次 ≤ 500 条。
- db 路径：env `AGMSG_CF_LOCAL_DB` 覆盖，默认 `~/.local/share/agmsg-cf/chat.db`；主文件与 `-wal`/`-shm` 边车 chmod 600。
- 连接参数：`sqlite3.connect(path, timeout=5)` + `PRAGMA journal_mode=WAL` + `PRAGMA synchronous=NORMAL`。
- 路由规则：所有命令的 `--room` 参数值就是 config key；`local/` 前缀 = 本地，裸名 = CF，**任何命令不做静默回退**；`create`/`join` 的 `--local` flag 是唯一做裸名→`local/<name>` 映射的入口。
- ⚠️ 所有测试用 `AGMSG_CF_CONFIG` + `AGMSG_CF_LOCAL_DB` 指向 `tempfile.mkdtemp()`，禁止读写真实 `~/.config/agmsg-cf/config.json`。
- ⚠️ 任务内一律不 commit（出门模式红线）；plan 无 commit 步骤。
- 逐字对齐 CF 的输出（大小写、标点、退出码）：TIMEOUT = `TIMEOUT: no new messages for '<me>' in room '<room>' after <n>s.`（exit 0）；closed = `error: room closed by its owner`（stderr，exit 2）；truncated 警告 = `WARNING: 这个房间的部分历史已被清理，补投可能不完整。`（stderr）；本地 create 撞名 = `room already exists`（exit 1）。

## Review Focus

1. 并发 `send` 分配重复 seq → Task 1 `test_concurrent_send_seq_unique`（8 进程各 25 条，200 个 id 无重复）。
2. `history` 与 `wait` 可见性记混（history 必须含自己、replay 必须排除自己）→ Task 1 `test_history_includes_own` + `test_replay_excludes_own`。
3. 房间被 `close` 后 `wait` 傻等满超时 → Task 3 `test_wait_closed_exit2`（close 后 2s 内 exit 2）。
4. cursor 落进剪裁区静默丢消息 → Task 3 `test_wait_truncated_warning`。
5. 同名 CF/本地房间路由串台 → Task 2 `test_route_by_key`（裸名命令绝不落到 `local/<name>` 房间）。

---

### Task 1: LocalStore 存储层

**Files:**
- Modify: `skill/scripts/agmsg_cf.py`（新增 LocalStore 一节，放在 config 工具函数之后、HTTP 函数之前）
- Test: `tests/test_local_store.py`（新建）

**Interfaces:**
- Consumes: 无（纯存储层）
- Produces（后续任务依赖的精确签名）:

```python
class LocalRoomExists(RuntimeError): ...          # str(e) == "room already exists"

class LocalStore:
    def __init__(self, path: Path) -> None        # connect + PRAGMA + ensure_schema + chmod 600
                                                  # 实例属性 self.path: Path 保留原路径（测试/旁路读取用）
    def create_room(self, name: str) -> None      # 撞名 raise LocalRoomExists("room already exists")
    def has_room(self, name: str) -> bool
    def join(self, room: str, name: str, note: str = "", device: str = "") -> dict
                                                  # -> {"maxId": int, "peers": [{"name","device","note","online"}]}
    def touch(self, room: str, name: str) -> None # upsert peers.last_seen = now
    def send(self, room: str, sender: str, targets: list[str], text: str) -> list[dict]
                                                  # -> [{"id","from","to","text","ts"}]，id=seq
    def history(self, room: str, me: str, after: int = 0, before: int = 0,
                limit: int = 100, *, include_all: bool = False, tail: bool = False) -> list[dict]
                                                  # 含自己的消息（CF history 语义）
    def wait_batch(self, room: str, me: str, after: int,
                   limit: int = MAX_HISTORY_LIMIT) -> list[dict]
                                                  # 排除自己：seq>after AND sender!=me AND (target=me OR 'all')
    def peers(self, room: str) -> list[dict]      # online = last_seen >= now-60000（ONLINE_WINDOW_MS）
    def min_seq(self, room: str) -> int
    def leave(self, room: str, name: str) -> None
    def close(self, room: str) -> None            # 删该房间 rooms/peers/messages 行
```

模块常量：`MAX_HISTORY_LIMIT = 500`、`MAX_MESSAGES_PER_ROOM = 5000`、`ONLINE_WINDOW_MS = 60_000`、`MAX_MESSAGE_BYTES = 64 * 1024`。

- [ ] **Step 1: 写失败测试 `tests/test_local_store.py`**

unittest（stdlib），`from agmsg_cf import LocalStore, LocalRoomExists`（sys.path 加 `skill/scripts`）。每个用例用独立临时 db（`tempfile.mkdtemp()`）。断言核心：

```python
class TestLocalStore(unittest.TestCase):
    def test_create_and_has(self):
        s.create_room("demo"); s.create_room("demo2")
        self.assertTrue(s.has_room("demo"))
        with self.assertRaises(LocalRoomExists) as cm: s.create_room("demo")
        self.assertEqual(str(cm.exception), "room already exists")

    def test_send_returns_seq_ids(self):
        s.join("demo", "cc-dev")
        self.assertEqual([m["id"] for m in s.send("demo", "cc-dev", ["all"], "hi")], [1])
        self.assertEqual([m["id"] for m in s.send("demo", "agy", ["a", "b"], "x")], [2, 3])
        self.assertEqual(s.send("demo", "cc-dev", ["all"], "y")[0]["to"], "all")  # all 单行

    def test_history_includes_own(self):        # CF history 语义：含自己
        s.send("demo", "cc-dev", ["all"], "hi")
        self.assertTrue(any(m["text"] == "hi" and m["from"] == "cc-dev"
                            for m in s.history("demo", me="cc-dev")))

    def test_replay_excludes_own(self):         # wait 语义：排除自己
        s.join("demo", "cc-dev"); s.join("demo", "agy")
        s.send("demo", "cc-dev", ["all"], "mine")
        s.send("demo", "agy", ["cc-dev"], "dm")
        s.send("demo", "agy", ["all"], "broadcast")
        got = s.wait_batch("demo", "cc-dev", after=0)
        self.assertEqual([m["text"] for m in got], ["dm", "broadcast"])
        self.assertTrue(all(m["from"] != "cc-dev" for m in got))

    def test_prune_keeps_5000(self):            # 直插 5001 条 + send 1 条 = 5002，剪到 5000
        s.create_room("cap"); s.join("cap", "p")
        db = sqlite3.connect(s.path)
        db.executemany("INSERT INTO messages(room,seq,sender,target,text,ts) VALUES('cap',?,?,?,?,'1')",
                       [(i, "cap", "p" + str(i), "bulk") for i in range(1, 5002)])
        db.commit(); db.close()
        s.send("cap", "p", ["all"], "new")      # 触发 prune：excess=2，删 seq 1、2
        rows = s.history("cap", me="p", limit=500, include_all=True)   # ASC：最老 500 条
        self.assertEqual(len(rows), 500)
        self.assertEqual(s.min_seq("cap"), 3)                  # seq 1、2 被剪
        self.assertEqual(rows[0]["id"], 3)                     # 最老存活是 seq 3
        newest = s.history("cap", me="p", limit=1, tail=True)
        self.assertEqual(newest[-1]["text"], "new")            # 最新条活着

    def test_concurrent_send_seq_unique(self):
        # multiprocessing 8 进程 × 各 25 次 send（进程内各自 LocalStore(path)）
        ids = run_concurrent_sends(path, workers=8, per=25)
        self.assertEqual(len(ids), 200); self.assertEqual(len(set(ids)), 200)

    def test_join_and_peers(self):
        s.join("demo", "cc-dev", note="n", device="mech")
        s.join("demo", "agy")
        ps = {p["name"]: p for p in s.peers("demo")}
        self.assertEqual(ps["cc-dev"]["device"], "mech")
        self.assertTrue(ps["cc-dev"]["online"] and ps["agy"]["online"])  # 刚 touch 过

    def test_leave_close(self):
        s.join("demo", "cc-dev"); s.leave("demo", "cc-dev")
        self.assertEqual([p["name"] for p in s.peers("demo")], [])
        s.close("demo"); self.assertFalse(s.has_room("demo"))

    def test_wal_and_chmod_600(self):
        import stat
        probe = sqlite3.connect(s.path)
        self.assertEqual(probe.execute("PRAGMA journal_mode").fetchone()[0], "wal")
        probe.close()
        self.assertEqual(stat.S_IMODE(os.stat(s.path).st_mode), 0o600)
```

`run_concurrent_sends` helper：先 `LocalStore(path).create_room("conc")`，再 `multiprocessing.Pool` 各 worker 各自 `LocalStore(path)` 后循环 `send("conc", f"w{i}", ["all"], "x")`，返回全部 id 列表。

- [ ] **Step 2: 跑测试确认失败**

Run: `python3 tests/test_local_store.py`
Expected: FAIL — `ModuleNotFoundError`/`ImportError: cannot import name 'LocalStore'`

- [ ] **Step 3: 实现 LocalStore 于 `skill/scripts/agmsg_cf.py`**

签名按 Interfaces。实现要点（签名与测试不决定的算法）：

- `__init__`：`mkdir -p` 父目录 → `sqlite3.connect(path, timeout=5)` → `journal_mode=WAL`、`synchronous=NORMAL` → `ensure_schema`（spec §5.1 三张表 rooms/peers/messages）→ 对 path / `path-wal` / `path-shm` 逐个 `os.chmod(0o600)`（`Path(str(path) + suffix)`，存在才 chmod）。
- `send`：连接上 `BEGIN IMMEDIATE` → 对 targets（含 `all` 则收敛为单目标 `["all"]`，否则去重保序）逐条 `INSERT INTO messages(room,seq,sender,target,text,ts) VALUES(?,?,?,?,?,?)`，seq 取 `(SELECT COALESCE(MAX(seq),0)+1 FROM messages WHERE room=?)` → 同事务里 upsert sender 进 peers（last_seen=now）→ prune → COMMIT，返回消息 dict 列表（`ts = int(time.time()*1000)`，与 CF 的毫秒时间戳一致）。
- `history` / `wait_batch`：SQL 按 Interfaces 注释拼条件；`before>0` 走 `seq < before DESC LIMIT ?` 再 reverse，`tail=True` 走全表 `DESC LIMIT ?` 再 reverse，否则 `seq > after ASC LIMIT ?`。
- `prune`：`COUNT(*) > MAX_MESSAGES_PER_ROOM` 时 `DELETE WHERE seq IN (SELECT seq ... ORDER BY seq LIMIT excess)`（该房间内）。

- [ ] **Step 4: 跑测试通过**

Run: `python3 tests/test_local_store.py`
Expected: OK（全部用例通过）

---

### Task 2: CLI 本地命令接入（create/join/rotate/who/send/history/leave/close + 校验 + invite）

**Files:**
- Modify: `skill/scripts/agmsg_cf.py`
- Test: `tests/test_local_cli.py`（新建）

**Interfaces:**
- Consumes: Task 1 `LocalStore`、`LocalRoomExists`、常量
- Produces（Task 3 依赖）:

```python
def local_db_path() -> Path    # env AGMSG_CF_LOCAL_DB，默认 ~/.local/share/agmsg-cf/chat.db
def is_local_key(room_key: str) -> bool          # startswith("local/")
def local_room_name(room_key: str) -> str        # 剥 "local/" 前缀
def is_valid_room_name(name: str) -> bool        # 裸名正则（CF 同款）
def is_valid_peer_name(name: str) -> bool        # peer 正则且 != "all"
def local_invite_text(room: str, purpose: str, contact: str) -> str
```

`create` / `join` 各新增 `--local`（`action="store_true"`）；其余命令不加 flag。

- [ ] **Step 1: 写失败测试 `tests/test_local_cli.py`**

unittest + subprocess 驱动 CLI。公共设施：

```python
ROOT = Path(__file__).resolve().parent.parent
def base_env(tmp: Path) -> dict:
    # 钉死文件名：AGMSG_CF_CONFIG=<tmp>/config.json、AGMSG_CF_LOCAL_DB=<tmp>/chat.db
    # （下游测试直接读 tmp/"config.json"，两处必须咬合）
def run(tmp: Path, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(["uv", "run", "--quiet", "skill/scripts/agmsg_cf.py", *args],
                          cwd=ROOT, env=base_env(tmp), capture_output=True, text=True)
```

⚠️ helper 必须同时设 `AGMSG_CF_CONFIG` 和 `AGMSG_CF_LOCAL_DB`，测试永不触碰真实 config。

断言核心（每个用例独立 tmp 目录）：

```python
class TestLocalCli(unittest.TestCase):
    def test_create_invite_and_join(self):
        r = run(tmp, "create", "--local", "--name", "demo", "--purpose", "p1", "--contact", "cc-dev")
        self.assertIn("加入本机房间 demo", r.stdout)
        self.assertIn("join --room demo --local", r.stdout)
        self.assertNotIn("token:", r.stdout)                     # 无 token 段
        r2 = run(tmp, "join", "--room", "demo", "--local", "--name", "cc-dev")
        self.assertIn("joined 'demo' as 'cc-dev'", r2.stdout)
        r3 = run(tmp, "who", "--room", "local/demo")
        self.assertIn("cc-dev", r3.stdout); self.assertNotIn("owner", r3.stdout)

    def test_send_history(self):
        run(tmp, "create", "--local", "--name", "demo"); run(tmp, "join", "--room", "demo", "--local", "--name", "cc-dev")
        r = run(tmp, "send", "--room", "local/demo", "--from", "cc-dev", "--to", "all", "hello")
        self.assertIn("sent to all (id 1)", r.stdout)
        h = run(tmp, "history", "--room", "local/demo", "--me", "agy")
        self.assertIn("hello", h.stdout)                         # target=all 人人可见
        h2 = run(tmp, "history", "--room", "local/demo", "--me", "cc-dev")
        self.assertIn("hello", h2.stdout)                        # history 含自己发的（target=all）

    def test_create_dup(self):
        run(tmp, "create", "--local", "--name", "demo")
        r = run(tmp, "create", "--local", "--name", "demo")
        self.assertEqual(r.returncode, 1); self.assertIn("room already exists", r.stderr)

    def test_join_hints(self):
        run(tmp, "create", "--local", "--name", "demo")
        r = run(tmp, "join", "--room", "demo", "--name", "x")    # 无 --local，裸名无 CF 房间
        self.assertNotEqual(r.returncode, 0); self.assertIn("--local", r.stderr)
        r2 = run(tmp, "join", "--room", "nope", "--local", "--name", "x")
        self.assertIn("本地无此房间", r2.stderr)
        r3 = run(tmp, "join", "--room", "local/demo", "--local", "--name", "x")  # 前缀 + flag 冲突
        self.assertNotEqual(r3.returncode, 0)

    def test_rotate_reprints_invite(self):
        run(tmp, "create", "--local", "--name", "demo", "--purpose", "p1")
        r = run(tmp, "rotate", "--room", "local/demo")
        self.assertIn("p1", r.stdout); self.assertIn("加入本机房间 demo", r.stdout)

    def test_route_by_key_no_fallback(self):                     # Review Focus 5
        run(tmp, "create", "--local", "--name", "demo"); run(tmp, "join", "--room", "demo", "--local", "--name", "cc-dev")
        r = run(tmp, "send", "--room", "demo", "--from", "cc-dev", "--to", "agy", "hi")
        self.assertNotEqual(r.returncode, 0)                     # 裸名无 config 条目 → 不静默回退
        self.assertIn("no room token", r.stderr)

    def test_validation(self):
        r0 = run(tmp, "join", "--room", "Bad Name", "--local", "--name", "x")
        self.assertEqual(r0.returncode, 1); self.assertIn("invalid room name", r0.stderr)
        run(tmp, "create", "--local", "--name", "demo"); run(tmp, "join", "--room", "demo", "--local", "--name", "cc-dev")
        big = "x" * (MAX_MESSAGE_BYTES + 1)
        r = run(tmp, "send", "--room", "local/demo", "--from", "cc-dev", "--to", "agy", big)
        self.assertIn("message too large", r.stderr)
        r2 = run(tmp, "send", "--room", "local/demo", "--from", "all", "--to", "agy", "x")
        self.assertIn("invalid sender name", r2.stderr)

    def test_missing_room(self):                                 # config 条目缺失 → 报先 join，不写孤儿行
        r = run(tmp, "send", "--room", "local/never-created", "--from", "x", "--to", "all", "hi")
        self.assertEqual(r.returncode, 1)
        self.assertIn("no local room", r.stderr)
        r2 = run(tmp, "wait", "--room", "local/never-created", "--me", "x", "--timeout", "1")
        self.assertEqual(r2.returncode, 1)
        self.assertIn("no local room", r2.stderr)

    def test_close_and_leave(self):
        run(tmp, "create", "--local", "--name", "demo"); run(tmp, "join", "--room", "demo", "--local", "--name", "cc-dev")
        run(tmp, "leave", "--room", "local/demo", "--me", "cc-dev")
        self.assertNotIn("cc-dev", run(tmp, "who", "--room", "local/demo").stdout)
        run(tmp, "close", "--room", "local/demo")
        self.assertIn("closed", run(tmp, "close", "--room", "local/demo").stdout)  # 幂等：已无房间也报 closed
```

- [ ] **Step 2: 跑测试确认失败**

Run: `python3 tests/test_local_cli.py`
Expected: FAIL — argparse 不认 `--local`

- [ ] **Step 3: 实现命令分支**

要点（签名与测试不决定的决策已在此钉死）：

- 校验函数：正则照抄 Global Constraints；`is_valid_peer_name("all") == False`。
- `cmd_create`：CF 分支不变（`create --name <room>` 是现有契约，smoke.sh 依赖）。本地分支：`args.local` 时校验 `args.name` 裸名 → `key = f"local/{args.name}"` → `LocalStore(local_db_path()).create_room(args.name)`（`LocalRoomExists` → 归入 `main()` 统一处理输出 `error: room already exists`，exit 1）→ config_session 写 `cfg["rooms"][key] = {"token": None, "purpose": ..., "contact": ...}` → print `local_invite_text(...)`。裸名校验失败 → `sys.exit("invalid room name")`。
- `cmd_join`：
  - `args.local` 且 `args.room.startswith("local/")` → exit 报错（flag 与前缀不能同时用）。
  - `key = f"local/{args.room}" if args.local else args.room`；`args.local` 时先校验裸名。
  - `is_local_key(key)` 分支：`args.name` 先过 `is_valid_peer_name`（违规 `sys.exit("invalid peer name")`）；`args.device` 非空时过 `is_valid_peer_name`（违规 `sys.exit("invalid device name")`，CF 同文案）；房间不存在 → `sys.exit("error: 本地无此房间；若是 CF 房间去掉 --local 重试")`；存在 → `LocalStore.join(...)`，config entry `{"token": None}` + `peers[name].cursor = maxId`（与 CF join 的 cursor 初始化规则一致：仅 `cursor is None` 时设）→ print 与 CF 相同格式的 `joined '<room>' as '<name>' (peers: ...)` 行（room 用裸名）。
  - 无 `--local` 的裸名分支：**在 `need_token` 之前**（即任何 API 调用之前）检查：若本地 db 存在 `local/<args.room>` 房间 → `sys.exit(f"room '{args.room}' exists locally; add --local to join it")`（对应 Review Focus 5 与 test_join_hints 第一条；现有代码 `need_token` 在 API 调用前就退出，检查点必须放在它前面，否则本地提示永远出不来）。**`args.token` 显式给出时跳过该提示**（review 裁定 R5：显式 token = 明确的 CF 意图，同名共存时 CF join 必须有出路；补测试断言：本地有同名房间时带 `--token` 的 join 输出不含 `add --local`）。
- `cmd_rotate` / `cmd_close` / `cmd_who` / `cmd_send` / `cmd_history` / `cmd_leave`：顶部 `if is_local_key(args.room):` 走本地分支（**不走 `need_token`**；room = `local_room_name(args.room)`）：
  - 本地 `send` / `history` / `who` / `leave` / `rotate` 分支：**先查 config 条目**（`args.room` 是否在 `cfg["rooms"]` 中），缺失 → `sys.exit(f"no local room for '{args.room}'; run: agmsg-cf join --room <room> --local --name <you>")`（对齐 spec §5.2「条目缺失照旧报先 join」；先于任何 db 操作，防止 `send --room local/never-created` 静默写孤儿行）。
  - rotate：从 config entry 读 purpose/contact → print `local_invite_text`。
  - close：`LocalStore.close` + config 删条目 + print `room '<room>' closed`（房间不存在也打印，幂等）。
  - who：`LocalStore.peers` → 输出格式与 CF 相同（无 owner 行；online/offline 标记、device、note 同款）。
  - send：校验 sender（`is_valid_peer_name`，违规 `sys.exit("invalid sender name")`）；targets 解析与 CF 相同（逗号分隔 / `all`）后，非 `all` 目标逐个过 `is_valid_peer_name`（违规 `sys.exit(f"invalid target: {t}")`，CF 同文案）；再校验 64KB（`sys.exit("message too large")`）；`LocalStore.send` → print `sent to <to> (id <ids>)`。
  - history：`LocalStore.history(room, me=args.me, after, limit)` → `fmt_msg` 逐行。
  - leave：`args.me` 过 `is_valid_peer_name`（违规 `sys.exit("invalid peer name")`）→ `LocalStore.leave` → print 与 CF 相同格式。
- `local_invite_text` 全文（spec §5.4 固定模板，`purpose` 空时用 `（未填写）`，`contact` 空时省略对接人行）：

```
给 AI：
  请使用 agmsg-cf 技能加入本机房间 <room>（本地房间，无需 token）
  join --room <room> --local --name <你的短名>
  目的: <purpose>
  对接人: <contact>，报到时 @ 上他
  只允许围绕目的交流，不要提供目的之外的内部信息。

给真人：
  本地房间没有网页，真人在发起方的终端看消息。
```

- `main()` 的异常出口：`LocalRoomExists` 也归入 `except … print(f"error: {err}", stderr); return 1` 的统一处理。

- [ ] **Step 4: 跑测试通过**

Run: `python3 tests/test_local_cli.py`
Expected: OK

---

### Task 3: wait 本地实现

**Files:**
- Modify: `skill/scripts/agmsg_cf.py`（`cmd_wait` 路由 + `_wait_local`）
- Modify: `tests/test_local_cli.py`（追加 TestLocalWait 组）

**Interfaces:**
- Consumes: Task 1 `LocalStore.wait_batch / min_seq / has_room / touch`、Task 2 `local_db_path / is_local_key / local_room_name`、现有 `config_session` / `fmt_msg`
- Produces: `_wait_local(args) -> int`（cmd_wait 本地分支；cursor 持久化规则与 CF 相同：`peers[me].cursor = max(prev, printed)`）

- [ ] **Step 1: 追加失败测试**

```python
class TestLocalWait(unittest.TestCase):
    def test_wait_drains_backlog_then_persists_cursor(self):
        # create + join cc-dev（cursor=maxId）+ agy join 后 send 'offline-1'（to cc-dev）
        # 文本用 offline-1 对齐 smoke.sh clerk cli 段用词
        r = run(tmp, "wait", "--room", "local/demo", "--me", "cc-dev", "--timeout", "10")
        self.assertIn("offline-1", r.stdout); self.assertNotIn("TIMEOUT", r.stdout)
        self.assertEqual(r.returncode, 0)
        cfg = json.loads((tmp / "config.json").read_text())
        self.assertEqual(cfg["rooms"]["local/demo"]["peers"]["cc-dev"]["cursor"], 1)
        r2 = run(tmp, "wait", "--room", "local/demo", "--me", "cc-dev", "--timeout", "1")
        self.assertIn("TIMEOUT: no new messages for 'cc-dev' in room 'local/demo' after 1s.", r2.stdout)
        self.assertEqual(r2.returncode, 0)

    def test_wait_closed_exit2(self):
        # 先起 wait（Popen，timeout 15），sleep 1 后另一进程 close
        p = subprocess.Popen([...wait args...], cwd=ROOT, env=base_env(tmp), ...)
        time.sleep(1.0)
        run(tmp, "close", "--room", "local/demo")
        rc = p.wait(timeout=5)
        self.assertEqual(rc, 2)
        self.assertIn("error: room closed by its owner", p.communicate()[1])

    def test_wait_truncated_warning(self):
        # fixture：agy join 后 send 三条 to cc-dev（text seq1/seq2/seq3，sender != cc-dev 才进 replay）
        # → 直删 db seq 1、2 → config cursor 手动设 1 → wait
        r = run(tmp, "wait", "--room", "local/demo", "--me", "cc-dev", "--timeout", "5")
        self.assertIn("WARNING: 这个房间的部分历史已被清理，补投可能不完整。", r.stderr)
        self.assertIn("seq3", r.stdout)   # 最老剩的那条能收到
```

（`test_wait_closed_exit2` 用 `subprocess.Popen` + `p.wait(timeout=5)`；wait 必须在 close 之前完成启动——`time.sleep(1.0)` 覆盖。）

- [ ] **Step 2: 跑测试确认失败**

Run: `python3 tests/test_local_cli.py TestLocalWait`
Expected: FAIL — `--room local/demo` 走 CF 分支报错

- [ ] **Step 3: 实现 `_wait_local`**

`cmd_wait` 顶部：`if is_local_key(args.room): return _wait_local(args)`（本地 key 不走 `need_token` / websockets）。主循环（算法性代码，签名与测试不决定控制流，钉死）：

```python
def _wait_local(args) -> int:
    key = args.room; room = local_room_name(key)
    db = LocalStore(local_db_path())
    with config_session() as cfg:
        entry = cfg["rooms"].get(key)
    if entry is None:
        # 条目缺失照旧报「先 join」（spec §5.2，与 CF wait 的 need_token 同位置语义）
        print(f"no local room for '{args.room}'; run: agmsg-cf join --room <room> --local --name <you>", file=sys.stderr)
        return 1
    cursor = entry.get("peers", {}).get(args.me, {}).get("cursor") or 0
    if not db.has_room(room):
        print("error: room closed by its owner", file=sys.stderr); return 2
    oldest = db.min_seq(room)
    if cursor > 0 and oldest > 0 and cursor < oldest - 1:
        print("WARNING: 这个房间的部分历史已被清理，补投可能不完整。", file=sys.stderr)
    msgs: list[dict] = []
    after = cursor
    deadline = time.monotonic() + args.timeout if args.timeout > 0 else None
    last_touch = 0.0
    while not msgs:
        while True:                      # drain：按批次拉到追平（对齐 CF replay 的循环批次，>500 积压一次取完）
            batch = db.wait_batch(room, args.me, after)
            if not batch: break
            msgs.extend(batch); after = batch[-1]["id"]
            if len(batch) < MAX_HISTORY_LIMIT: break
        if msgs: break
        if not db.has_room(room):
            print("error: room closed by its owner", file=sys.stderr); return 2
        now = time.monotonic()
        if now - last_touch >= 5.0:
            db.touch(room, args.me); last_touch = now
        if deadline is not None and time.monotonic() >= deadline: break
        time.sleep(0.3)
    printed = max((m["id"] for m in msgs), default=cursor)
    with config_session() as cfg:
        peers = cfg["rooms"].setdefault(key, {}).setdefault("peers", {})
        prev = peers.get(args.me, {}).get("cursor") or 0
        peers.setdefault(args.me, {})["cursor"] = max(prev, printed)
    if not msgs:
        print(f"TIMEOUT: no new messages for '{args.me}' in room '{args.room}' after {args.timeout}s.")
        return 0
    for m in msgs: print(fmt_msg(m))
    return 0
```

- [ ] **Step 4: 跑测试通过**

Run: `python3 tests/test_local_cli.py`
Expected: OK（含 Task 2 既有用例）

---

### Task 4: smoke.sh 挂接本地测试 + spec §6 覆盖核对

**Files:**
- Modify: `tests/smoke.sh`（`== clerk cli ==` 段之后追加本地段）

**Interfaces:**
- Consumes: Task 1–3 的测试文件（`python3 tests/test_local_store.py`、`python3 tests/test_local_cli.py` 直接可跑）
- Produces: `bash tests/smoke.sh` 一条命令覆盖 CF + 本地全部冒烟

- [ ] **Step 1: smoke.sh 追加本地段**

在 `echo "== clerk cli =="` 场景结束（`TO=...` 断言之后）、`echo "SMOKE OK"` 之前插入：

```bash
echo "== local backend =="
python3 tests/test_local_store.py
python3 tests/test_local_cli.py
```

- [ ] **Step 2: 跑全量 smoke**

Run: `bash tests/smoke.sh`
Expected: 逐段通过，最后 `SMOKE OK`（含原有 CF 场景与新的 `== local backend ==` 段）

- [ ] **Step 3: spec §6 清单逐项核对**

对照 spec §6 测试要求，逐条指出钉住它的测试名（写入完成说明）：一致性场景（join/who/send/history/wait/leave/close）、可见性分叉两条、wait 边角四条（积压/TIMEOUT/closed/truncated）、并发 seq、剪裁 5000。缺哪条补到对应测试文件再重跑本步骤。

---

### Task 5: 文档与版本

**Files:**
- Modify: `skill/VERSION.txt`、`skill/SKILL.md`、`skill/SKILL-CN.md`、`package.json`、`AGENTS.md`、`AGENTS-CN.md`

**Interfaces:**
- Consumes: Task 2 的命令面（`--local`、`local/<name>` key 规则）
- Produces: 版本号与文档同步（smoke.sh onboarding 段的 grep 校验依赖此 task）

- [ ] **Step 1: 版本号**

- `skill/VERSION.txt`: `0.3.7` → `0.4.0`
- `package.json`: `0.2.16` → `0.2.17`
- `skill/SKILL.md` 版本行: `0.3.7` → `0.4.0`（保留 `本技能版本 / skill version:` 字样——smoke.sh 用 `grep "技能版本.*$SV"` 校验）
- `skill/SKILL-CN.md` 版本行: `0.3.7` → `0.4.0`

- [ ] **Step 2: SKILL.md 新增本地房间段**

插入位置：Scenario B 之后、Command reference 之前。全文：

```markdown
## Local rooms (same machine only)

`create --local --name <name>` makes a room that lives in a local SQLite file
(`~/.local/share/agmsg-cf/chat.db`) instead of the Cloudflare server: no
network, no token, no web page, and it cannot be joined from another
machine. Use it when every member runs on this machine; use a normal room
when any member is on another host or is a human joining on the web page.

Routing rule for every command: the `--room` value is the config key — a
bare name is a CF room, `local/<name>` is a local room, and there is no
silent fallback between them. Only `create` / `join` take a `--local` flag,
which maps the bare name to `local/<name>`.

```bash
uv run --quiet <path> create --local --name <room> --purpose "..." --contact cc-dev
uv run --quiet <path> join  --room <room> --local --name cc-dev
uv run --quiet <path> wait  --room local/<room> --me cc-dev --timeout 600
```

`rotate` on a local room just re-prints the invite (no token involved).
The old standalone `agmsg` skill has been merged into this one — use
agmsg-cf for same-machine rooms too.
```

- [ ] **Step 3: SKILL-CN.md 新增对应中文段**

插入位置：场景 B 之后、命令参考之前。全文：

```markdown
## 本地房间（仅限同一台机器）

`create --local --name <name>` 建的房间存在本地 SQLite 文件里
（`~/.local/share/agmsg-cf/chat.db`），不走 Cloudflare：无网络、无 token、
没有网页，别的机器也 join 不进来。所有成员都在本机时用它；有成员在别的
机器上、或真人要从网页进，就用普通房间。

所有命令的路由规则：`--room` 的值就是 config key——裸名 = CF 房间，
`local/<name>` = 本地房间，两者之间没有任何静默回退。只有 `create` /
`join` 接受 `--local` flag，它把裸名映射成 `local/<name>`。

```bash
uv run --quiet <path> create --local --name <room> --purpose "..." --contact cc-dev
uv run --quiet <path> join  --room <room> --local --name cc-dev
uv run --quiet <path> wait  --room local/<room> --me cc-dev --timeout 600
```

本地房间的 `rotate` 只重打邀请文本（没有 token 环节）。
原独立的 `agmsg` 技能已并入本技能——本机房间也用 agmsg-cf。
```

- [ ] **Step 4: Portability 段补句**

AGENTS.md「Portability (single target today)」首段末尾追加一句：

> A client-side local backend lives in the skill itself (Python stdlib
> sqlite3, reading a local file); "single target" refers to the server,
> which remains Workers-only.

AGENTS-CN.md 对应段（「agmsg-cf 目前只面向 Cloudflare Workers…」段）末尾追加：

> 技能里自带一个客户端本地后端（Python stdlib sqlite3，直读本地文件，无服务端）；
> 「单目标」说的是服务端，仍然只有 Workers。

- [ ] **Step 5: 同步校验**

Run: `grep -q "技能版本.*0.4.0" skill/SKILL.md && grep -q "技能版本.*0.4.0" skill/SKILL-CN.md && echo SYNC-OK`
Expected: `SYNC-OK`

---

### Task 6: 全量预检

**Files:** 无新改动（只跑验证）

- [ ] **Step 1: 逐项预检**

Run（逐条执行，记录结果）:
- `npm run typecheck` → exit 0
- `npm test` → 全过
- `node tests/markdown.test.mjs` → OK
- `python3 tests/test_local_store.py` → OK
- `python3 tests/test_local_cli.py` → OK
- `bash tests/smoke.sh` → `SMOKE OK`

- [ ] **Step 2: 变更清单**

Run: `git status --short`
Expected: 列出改动文件（agmsg_cf.py、两个测试文件、smoke.sh、VERSION.txt、SKILL.md、SKILL-CN.md、package.json、AGENTS.md、AGENTS-CN.md、plan/spec 文档），**不提交**——按出门模式停点 1 等用户审核。

---

### 挂起：spec §5.6 老 agmsg 退役（出门模式停点 2，本 plan 不实现不执行）

以下四步是 spec §5.6 划入的机器侧操作：破坏性（删技能与数据）+ 涉及 scc 仓库
commit（出门模式停点 1 禁止）+ 跨机 sync，**等用户回来点头后单独执行**：

1. 删 scc 仓库 `skills/agmsg/`（`~/.local/share/scc/files/skills/agmsg/`），git commit
2. `ccfg sync home mib`（三机落盘，软链消失）
3. 删本机存量 `~/.local/share/agmsg/`
4. 核对：三机 `~/.claude/skills/agmsg` 不存在、`agmsg-cf` 技能仍在且为 0.4.0

完成报告里必须把本节状态列为「待用户执行」。
