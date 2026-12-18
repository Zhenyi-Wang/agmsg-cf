#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = ["websockets>=13"]
# ///
"""agmsg-cf — cross-host chat rooms for AI CLIs and humans.

agmsg-cf：给 AI CLI 和人用的跨主机聊天室。
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import fcntl
import json
import os
import re
import socket
import sqlite3
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

CONFIG_PATH = Path(
    os.environ.get("AGMSG_CF_CONFIG", "~/.config/agmsg-cf/config.json")
).expanduser()
DEFAULT_SERVER = os.environ.get("AGMSG_CF_SERVER", "https://msg.346751.xyz")
USER_AGENT = "agmsg-cf/0.1 (+https://github.com/Zhenyi-Wang/agmsg-cf)"


def load_config() -> dict:
    if not CONFIG_PATH.exists():
        return {"server": DEFAULT_SERVER, "key": None, "rooms": {}}
    raw = CONFIG_PATH.read_text(encoding="utf-8").strip()
    if not raw:
        return {"server": DEFAULT_SERVER, "key": None, "rooms": {}}
    data = json.loads(raw)
    data.setdefault("server", DEFAULT_SERVER)
    data.setdefault("key", None)
    data.setdefault("rooms", {})
    return data


def save_config(cfg: dict) -> None:
    CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = CONFIG_PATH.with_suffix(".tmp")
    tmp.write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.chmod(tmp, 0o600)
    tmp.replace(CONFIG_PATH)


def room_entry(cfg: dict, room: str) -> dict:
    return cfg["rooms"].setdefault(room, {"token": None, "peers": {}})


def peer_cursor(cfg: dict, room: str, name: str) -> int | None:
    return room_entry(cfg, room).setdefault("peers", {}).get(name, {}).get("cursor")


@contextlib.contextmanager
def config_session():
    """Locked read-modify-write so concurrent identities do not clobber each other.

    加锁的读-改-写，避免多个身份进程互相覆盖配置。
    """
    CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    lock_path = CONFIG_PATH.with_name(CONFIG_PATH.name + ".lock")
    with open(lock_path, "a", encoding="utf-8") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        try:
            cfg = load_config()
            yield cfg
            save_config(cfg)
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)


# ---------------- local store / 本地存储 ----------------

MAX_HISTORY_LIMIT = 500
MAX_MESSAGES_PER_ROOM = 5000
ONLINE_WINDOW_MS = 60_000
MAX_MESSAGE_BYTES = 64 * 1024


class LocalRoomExists(RuntimeError):
    pass


class LocalStore:
    """SQLite backend for `--local` rooms: one db file, many rooms, no server.

    本地房间共享一个 db 文件，每房间独立 seq，语义对齐 CF 的 Room。
    """

    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        # isolation_level=None: autocommit, so send() drives BEGIN IMMEDIATE itself
        self.db = sqlite3.connect(self.path, timeout=5, isolation_level=None)
        self._set_wal()
        self.db.execute("PRAGMA synchronous=NORMAL")
        self._ensure_schema()
        # WAL sidecars are created by the pragma/schema above; fix all three now,
        # SQLite would otherwise create them with the process umask.
        # 主文件和 WAL 边车一律 600，只设主文件会漏权限目标。
        for suffix in ("", "-wal", "-shm"):
            target = Path(str(self.path) + suffix)
            if target.exists():
                os.chmod(target, 0o600)

    def __del__(self) -> None:
        with contextlib.suppress(Exception):
            self.db.close()

    def _set_wal(self) -> None:
        # Switching journal mode needs a brief exclusive lock and does NOT honor the
        # busy timeout, so processes racing to open a fresh db would fail; check
        # first (read-only, contention-free), then retry the switch briefly.
        # 切 WAL 要短暂独占且不吃 busy timeout，并发首开时先查再重试。
        if self.db.execute("PRAGMA journal_mode").fetchone()[0] == "wal":
            return
        for _ in range(50):
            try:
                self.db.execute("PRAGMA journal_mode=WAL").fetchone()
                return
            except sqlite3.OperationalError:
                time.sleep(0.1)
        raise sqlite3.OperationalError("could not enable WAL mode: database stayed locked")

    def _ensure_schema(self) -> None:
        self.db.executescript(
            """
            CREATE TABLE IF NOT EXISTS rooms   (name TEXT PRIMARY KEY, created INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS peers   (room TEXT NOT NULL, name TEXT NOT NULL,
                                                device TEXT NOT NULL DEFAULT '',
                                                note TEXT NOT NULL DEFAULT '',
                                                last_seen INTEGER NOT NULL DEFAULT 0,
                                                PRIMARY KEY (room, name));
            CREATE TABLE IF NOT EXISTS messages(room TEXT NOT NULL, seq INTEGER NOT NULL,
                                                sender TEXT NOT NULL, target TEXT NOT NULL,
                                                text TEXT NOT NULL, ts INTEGER NOT NULL,
                                                PRIMARY KEY (room, seq));
            """
        )

    def create_room(self, name: str) -> None:
        try:
            self.db.execute(
                "INSERT INTO rooms (name, created) VALUES (?, ?)",
                (name, int(time.time() * 1000)),
            )
        except sqlite3.IntegrityError:
            raise LocalRoomExists("room already exists") from None

    def has_room(self, name: str) -> bool:
        row = self.db.execute("SELECT 1 FROM rooms WHERE name = ?", (name,)).fetchone()
        return row is not None

    def join(self, room: str, name: str, note: str = "", device: str = "") -> dict:
        # device/note truncated like room.ts join / 与 CF 同款截断（device 40、note 200）
        self.db.execute(
            """INSERT INTO peers (room, name, device, note, last_seen) VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(room, name) DO UPDATE SET
                 device = CASE WHEN excluded.device != '' THEN excluded.device ELSE peers.device END,
                 note = excluded.note,
                 last_seen = excluded.last_seen""",
            (room, name, device[:40], note[:200], int(time.time() * 1000)),
        )
        return {"maxId": self._max_seq(room), "peers": self.peers(room)}

    def touch(self, room: str, name: str) -> None:
        self.db.execute(
            "INSERT INTO peers (room, name, last_seen) VALUES (?, ?, ?) "
            "ON CONFLICT(room, name) DO UPDATE SET last_seen = excluded.last_seen",
            (room, name, int(time.time() * 1000)),
        )

    def send(self, room: str, sender: str, targets: list[str], text: str) -> list[dict]:
        if not targets:
            raise ValueError("missing target")
        ts = int(time.time() * 1000)
        unique = ["all"] if "all" in targets else list(dict.fromkeys(targets))
        with self._immediate_txn():
            out = []
            for target in unique:
                seq = self._next_seq(room)
                self.db.execute(
                    "INSERT INTO messages (room, seq, sender, target, text, ts) VALUES (?, ?, ?, ?, ?, ?)",
                    (room, seq, sender, target, text, ts),
                )
                out.append({"id": seq, "from": sender, "to": target, "text": text, "ts": ts})
            self.db.execute(
                "INSERT INTO peers (room, name, last_seen) VALUES (?, ?, ?) "
                "ON CONFLICT(room, name) DO UPDATE SET last_seen = excluded.last_seen",
                (room, sender, ts),
            )
            self._prune(room)
        return out

    def history(
        self,
        room: str,
        me: str,
        after: int = 0,
        before: int = 0,
        limit: int = 100,
        *,
        include_all: bool = False,
        tail: bool = False,
    ) -> list[dict]:
        n = min(max(1, int(limit)), MAX_HISTORY_LIMIT)
        where = "room = ?"
        params: list = [room]
        if not include_all:
            where += " AND (target = ? OR target = 'all')"
            params.append(me)
        cols = "SELECT seq, sender, target, text, ts FROM messages"
        if tail:
            rows = self.db.execute(
                f"{cols} WHERE {where} ORDER BY seq DESC LIMIT ?", [*params, n]
            ).fetchall()
            rows.reverse()
        elif before > 0:
            rows = self.db.execute(
                f"{cols} WHERE {where} AND seq < ? ORDER BY seq DESC LIMIT ?",
                [*params, before, n],
            ).fetchall()
            rows.reverse()
        else:
            rows = self.db.execute(
                f"{cols} WHERE {where} AND seq > ? ORDER BY seq LIMIT ?",
                [*params, after, n],
            ).fetchall()
        return [self._msg(r) for r in rows]

    def wait_batch(self, room: str, me: str, after: int, limit: int = MAX_HISTORY_LIMIT) -> list[dict]:
        n = min(max(1, int(limit)), MAX_HISTORY_LIMIT)
        rows = self.db.execute(
            """SELECT seq, sender, target, text, ts FROM messages
               WHERE room = ? AND seq > ? AND sender != ? AND (target = ? OR target = 'all')
               ORDER BY seq LIMIT ?""",
            (room, after, me, me, n),
        ).fetchall()
        return [self._msg(r) for r in rows]

    def peers(self, room: str) -> list[dict]:
        now = int(time.time() * 1000)
        rows = self.db.execute(
            "SELECT name, device, note, last_seen FROM peers WHERE room = ? ORDER BY name", (room,)
        ).fetchall()
        return [
            {"name": r[0], "device": r[1], "note": r[2], "online": r[3] >= now - ONLINE_WINDOW_MS}
            for r in rows
        ]

    def min_seq(self, room: str) -> int:
        row = self.db.execute(
            "SELECT COALESCE(MIN(seq), 0) FROM messages WHERE room = ?", (room,)
        ).fetchone()
        return int(row[0])

    def leave(self, room: str, name: str) -> None:
        self.db.execute("DELETE FROM peers WHERE room = ? AND name = ?", (room, name))

    def close(self, room: str) -> None:
        # one transaction so a mid-close kill cannot leave orphan peers/messages
        # 三条 DELETE 一个事务，避免中途被杀留下孤儿行。
        with self._immediate_txn():
            self.db.execute("DELETE FROM rooms WHERE name = ?", (room,))
            self.db.execute("DELETE FROM peers WHERE room = ?", (room,))
            self.db.execute("DELETE FROM messages WHERE room = ?", (room,))

    @contextlib.contextmanager
    def _immediate_txn(self):
        """BEGIN IMMEDIATE / COMMIT, rolling back on any failure.

        BEGIN 在 try 外：拿不到锁直接抛，无需回滚。
        """
        self.db.execute("BEGIN IMMEDIATE")
        try:
            yield
            self.db.execute("COMMIT")
        except BaseException:
            with contextlib.suppress(sqlite3.Error):
                self.db.execute("ROLLBACK")
            raise

    def _msg(self, r: tuple) -> dict:
        return {"id": r[0], "from": r[1], "to": r[2], "text": r[3], "ts": r[4]}

    def _next_seq(self, room: str) -> int:
        row = self.db.execute(
            "SELECT COALESCE(MAX(seq), 0) + 1 FROM messages WHERE room = ?", (room,)
        ).fetchone()
        return int(row[0])

    def _max_seq(self, room: str) -> int:
        row = self.db.execute(
            "SELECT COALESCE(MAX(seq), 0) FROM messages WHERE room = ?", (room,)
        ).fetchone()
        return int(row[0])

    def _prune(self, room: str) -> None:
        row = self.db.execute("SELECT COUNT(*) FROM messages WHERE room = ?", (room,)).fetchone()
        count = int(row[0])
        if count <= MAX_MESSAGES_PER_ROOM:
            return
        excess = count - MAX_MESSAGES_PER_ROOM
        self.db.execute(
            "DELETE FROM messages WHERE room = ? AND seq IN "
            "(SELECT seq FROM messages WHERE room = ? ORDER BY seq LIMIT ?)",
            (room, room, excess),
        )


# ---------------- local rooms / 本地房间 ----------------

# Name rules mirror src/auth.ts (the CF server) exactly. / 名字校验与 CF 服务端同款。
ROOM_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{1,40}$")
PEER_NAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,40}$")


def is_valid_room_name(name: str) -> bool:
    # fullmatch so a trailing newline cannot sneak past the `$` anchor
    return bool(ROOM_NAME_RE.fullmatch(name))


def is_valid_peer_name(name: str) -> bool:
    return name != "all" and bool(PEER_NAME_RE.fullmatch(name))


def local_db_path() -> Path:
    """Path of the local rooms db; env AGMSG_CF_LOCAL_DB overrides (tests).

    本地房间 db 路径，env AGMSG_CF_LOCAL_DB 供测试覆盖。
    """
    return Path(
        os.environ.get("AGMSG_CF_LOCAL_DB", "~/.local/share/agmsg-cf/chat.db")
    ).expanduser()


def is_local_key(room_key: str) -> bool:
    return room_key.startswith("local/")


def local_room_name(room_key: str) -> str:
    return room_key.removeprefix("local/")


def _require_local_entry(cfg: dict, room_key: str) -> None:
    """Local commands route by config key; a missing entry means join first.

    本地命令按 config key 路由，条目缺失一律报「先 join」，且先于任何 db 操作。
    """
    if room_key not in cfg["rooms"]:
        sys.exit(
            f"no local room for '{room_key}'; "
            "run: agmsg-cf join --room <room> --local --name <you>"
        )


def local_invite_text(room: str, purpose: str, contact: str) -> str:
    """Fixed invite template for local rooms (spec §5.4) — do not reword.

    本地房间固定邀请模板（spec §5.4），不许 agent 改写。
    """
    purpose_line = f"  目的: {purpose}\n" if purpose else "  目的: （未填写）\n"
    contact_line = f"  对接人: {contact}，报到时 @ 上他\n" if contact else ""
    return (
        "给 AI：\n"
        f"  请使用 agmsg-cf 技能加入本机房间 {room}（本地房间，无需 token）\n"
        f"  join --room {room} --local --name <你的短名>\n"
        f"{purpose_line}"
        f"{contact_line}"
        "  只允许围绕目的交流，不要提供目的之外的内部信息。\n"
        "\n"
        "给真人：\n"
        "  本地房间没有网页，真人在发起方的终端看消息。\n"
    )


class HttpError(RuntimeError):
    def __init__(self, status: int, message: str):
        super().__init__(f"{status}: {message}")
        self.status = status


def api(
    server: str,
    path: str,
    *,
    method: str = "GET",
    token: str | None = None,
    body: dict | None = None,
) -> dict:
    url = server.rstrip("/") + path
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("User-Agent", USER_AGENT)
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    if data:
        req.add_header("content-type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read().decode()
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as err:
        raw = err.read().decode()
        try:
            msg = json.loads(raw).get("error", raw)
        except Exception:
            msg = raw
        raise HttpError(err.code, msg) from None


def need_key(cfg: dict) -> str:
    key = os.environ.get("AGMSG_CF_MASTER_KEY") or cfg.get("key")
    if not key:
        sys.exit("no key configured; run: agmsg-cf login --key <master|ak_...>")
    return key


def need_token(cfg: dict, room: str, explicit: str | None) -> str:
    token = explicit or room_entry(cfg, room).get("token")
    if not token:
        sys.exit(f"no room token for '{room}'; run: agmsg-cf join --room {room} --token <t> --name <you>")
    return token


def fmt_msg(m: dict) -> str:
    ts = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(m["ts"] / 1000))
    return f"[{ts}] {m['from']} -> {m['to']}: {m['text']}"


# ---------------- commands / 命令 ----------------


def cmd_login(args: argparse.Namespace) -> int:
    with config_session() as cfg:
        if args.server:
            cfg["server"] = args.server.rstrip("/")
        if args.key:
            cfg["key"] = args.key.strip()
        server = cfg["server"]
    print(f"config saved to {CONFIG_PATH} (server {server})")
    return 0


def cmd_key(args: argparse.Namespace) -> int:
    cfg = load_config()
    if args.key_cmd == "create":
        ttl = parse_ttl(args.ttl)
        if ttl is None:
            print(f"invalid --ttl {args.ttl!r}; use e.g. 12h, 7d, 30m or never", file=sys.stderr)
            return 2
        res = api(
            cfg["server"],
            "/api/admin/keys",
            method="POST",
            token=need_key(cfg),
            body={"label": args.label, "ttl": ttl},
        )
        print(f"id:  {res['id']}")
        print(f"key: {res['key']}")
        print(f"expires: {fmt_expiry(res.get('expires', 0))}")
        print("(shown once; hand it to the user, it cannot be retrieved again)")
    elif args.key_cmd == "list":
        res = api(cfg["server"], "/api/admin/keys", token=need_key(cfg))
        for k in res["keys"]:
            flag = "revoked" if k["revoked"] else "active"
            print(
                f"{k['id']}  {k['label']:<20} {flag:<8} "
                f"created={fmt_expiry(k['created'])} expires={fmt_expiry(k.get('expires', 0))}"
            )
    elif args.key_cmd == "revoke":
        if args.all:
            keys = api(cfg["server"], "/api/admin/keys", token=need_key(cfg))["keys"]
            active = [k for k in keys if not k["revoked"]]
            for k in active:
                api(cfg["server"], f"/api/admin/keys/{k['id']}", method="DELETE", token=need_key(cfg))
            print(f"revoked {len(active)} key(s)")
        elif args.id:
            api(cfg["server"], f"/api/admin/keys/{args.id}", method="DELETE", token=need_key(cfg))
            print(f"revoked {args.id}")
        else:
            sys.exit("usage: agmsg-cf key revoke --id <id> | --all")
    return 0


def invite_text(server: str, room: str, token: str, purpose: str = "", contact: str = "") -> str:
    purpose_line = f"  目的: {purpose}\n" if purpose else "  目的: （未填写）\n"
    contact_line = f"  对接人: {contact}，报到时 @ 上他\n" if contact else ""
    human_contact = (
        f"  进入后先在房间里说一声，并 @{contact}。\n"
        if contact
        else "  进入后先在房间里说一声。\n"
    )
    return (
        "给 AI：\n"
        f"  请使用 agmsg-cf 技能加入房间 {room}\n"
        f"  token: {token}\n"
        f"{purpose_line}"
        f"{contact_line}"
        "  只允许围绕目的交流，不要提供目的之外的内部信息。\n"
        f"  如果你没有这个技能，先访问 {server}/init 按照提示安装\n"
        "\n"
        "给真人：\n"
        f"  直接打开 {server}/r/{room}\n"
        f"  使用 token {token} 登录\n"
        f"{human_contact}"
    )


def cmd_create(args: argparse.Namespace) -> int:
    if args.local:
        if not is_valid_room_name(args.name):
            sys.exit("invalid room name")
        key = f"local/{args.name}"
        LocalStore(local_db_path()).create_room(args.name)  # LocalRoomExists -> main()
        purpose = (args.purpose or "").strip()
        contact = (args.contact or "").strip()
        with config_session() as cfg:
            cfg["rooms"][key] = {"token": None, "purpose": purpose, "contact": contact}
        print(local_invite_text(args.name, purpose, contact))
        return 0
    cfg = load_config()
    res = api(cfg["server"], "/api/rooms", method="POST", token=need_key(cfg), body={"name": args.name})
    room = res["room"]
    purpose = (args.purpose or "").strip()
    contact = (args.contact or "").strip()
    with config_session() as cfg2:
        entry = room_entry(cfg2, room)
        entry["token"] = res["token"]
        if purpose:
            entry["purpose"] = purpose
        if contact:
            entry["contact"] = contact
    print(invite_text(cfg["server"], room, res["token"], purpose, contact))
    return 0


def cmd_rotate(args: argparse.Namespace) -> int:
    cfg = load_config()
    if is_local_key(args.room):
        # local rooms have no token to rotate; rotate just re-prints the invite
        # 本地房间没有 token，rotate 只重打邀请文本
        _require_local_entry(cfg, args.room)
        entry = cfg["rooms"][args.room]
        print(
            local_invite_text(
                local_room_name(args.room), entry.get("purpose", ""), entry.get("contact", "")
            )
        )
        return 0
    res = api(cfg["server"], f"/api/rooms/{args.room}/rotate-token", method="POST", token=need_key(cfg))
    entry = room_entry(cfg, args.room)
    purpose = entry.get("purpose", "")
    contact = entry.get("contact", "")
    with config_session() as cfg2:
        room_entry(cfg2, args.room)["token"] = res["token"]
    print(invite_text(cfg["server"], args.room, res["token"], purpose, contact))
    print("old token is now invalid")
    return 0


def cmd_close(args: argparse.Namespace) -> int:
    if is_local_key(args.room):
        # no owner check on local rooms; closing a missing room is a no-op
        # 本地房间无 owner 校验，房间不存在也照常报 closed（幂等）
        room = local_room_name(args.room)
        db_path = local_db_path()
        if db_path.exists():  # don't create an empty db just to close a typo
            LocalStore(db_path).close(room)
        with config_session() as cfg:
            cfg["rooms"].pop(args.room, None)
        print(f"room '{room}' closed")
        return 0
    cfg = load_config()
    api(cfg["server"], f"/api/rooms/{args.room}", method="DELETE", token=need_key(cfg))
    with config_session() as cfg2:
        cfg2["rooms"].pop(args.room, None)
    print(f"room '{args.room}' closed")
    return 0


def fmt_expiry(ms: int) -> str:
    if not ms:
        return "never"
    return time.strftime("%Y-%m-%d %H:%M", time.localtime(ms / 1000))


def parse_ttl(text: str) -> int | None:
    """Parse a lifetime into seconds; None means invalid. never -> 0."""
    t = (text or "").strip().lower()
    if t in ("never", "0"):
        return 0
    unit = {"m": 60, "h": 3600, "d": 86400}
    num = t[:-1] if t[-1:] in unit else t
    if t[-1:] in unit:
        mult = unit[t[-1]]
    else:
        mult = 86400  # bare number means days / 纯数字按天
    try:
        n = float(num)
    except ValueError:
        return None
    if n < 0:
        return None
    seconds = int(n * mult)
    if seconds > 366 * 86400:
        return None
    return seconds


def cmd_join(args: argparse.Namespace) -> int:
    cfg = load_config()
    if args.local and is_local_key(args.room):
        sys.exit("--local cannot be combined with a 'local/' room key; pass the bare name")
    if args.local:
        if not is_valid_room_name(args.room):
            sys.exit("invalid room name")
        key = f"local/{args.room}"
    else:
        key = args.room
    if is_local_key(key):
        room = local_room_name(key)
        if not is_valid_peer_name(args.name):
            sys.exit("invalid peer name")
        device = args.device or ""
        if device and not is_valid_peer_name(device):
            sys.exit("invalid device name")
        db_path = local_db_path()
        # a missing db file means the room cannot exist; don't create one for a typo
        # db 文件不存在时房间必不存在，别为拼错的房间名建出空 db
        store = LocalStore(db_path) if db_path.exists() else None
        if store is None or not store.has_room(room):
            sys.exit("error: 本地无此房间；若是 CF 房间去掉 --local 重试")
        res = store.join(room, args.name, note=args.note or "", device=device)
        with config_session() as cfg2:
            entry = room_entry(cfg2, key)
            peers = entry.setdefault("peers", {})
            if peers.get(args.name, {}).get("cursor") is None:
                peers.setdefault(args.name, {})["cursor"] = res["maxId"]
        print(f"joined '{room}' as '{args.name}' (peers: {', '.join(p['name'] for p in res['peers'])})")
        return 0
    # bare name with no --local: if a local room of that name exists, say so
    # before the token check, otherwise the hint would never surface. An
    # an explicit token argument signals CF intent — same-named rooms coexist (spec §5.2).
    # 无 --local 的裸名：本地已有同名房间时，在 need_token 之前提示加 --local；
    # 显式 --token 是明确的 CF 意图（两后端允许同名），不提示。
    db_path = local_db_path()
    if not args.token and db_path.exists() and LocalStore(db_path).has_room(args.room):
        sys.exit(f"room '{args.room}' exists locally; add --local to join it")
    token = need_token(cfg, args.room, args.token)
    res = api(
        cfg["server"],
        f"/api/rooms/{args.room}/join",
        method="POST",
        token=token,
        body={"name": args.name, "note": args.note or "", "device": args.device or ""},
    )
    with config_session() as cfg2:
        entry = room_entry(cfg2, args.room)
        if args.token:
            entry["token"] = args.token
        if res.get("instance"):
            entry["instance"] = res["instance"]
        peers = entry.setdefault("peers", {})
        if peers.get(args.name, {}).get("cursor") is None:
            peers.setdefault(args.name, {})["cursor"] = res["maxId"]
    print(f"joined '{args.room}' as '{args.name}' (peers: {', '.join(p['name'] for p in res['peers'])})")
    return 0


def cmd_who(args: argparse.Namespace) -> int:
    cfg = load_config()
    if is_local_key(args.room):
        # local rooms have no owner concept
        # 本地房间没有 owner 概念，只列 peers
        _require_local_entry(cfg, args.room)
        room = local_room_name(args.room)
        peers = LocalStore(local_db_path()).peers(room)
        if not peers:
            print(f"room '{room}' has no peers")
            return 0
        print(f"peers in '{room}':")
        for p in peers:
            mark = "online" if p["online"] else "offline"
            device = f" @{p['device']}" if p.get("device") else ""
            note = f" ({p['note']})" if p["note"] else ""
            print(f"- {p['name']}{device}{note} [{mark}]")
        return 0
    res = api(cfg["server"], f"/api/rooms/{args.room}/peers", token=need_token(cfg, args.room, args.token))
    owner = res.get("owner")
    if owner:
        print(f"owner: {owner['label']}")
    if not res["peers"]:
        print(f"room '{args.room}' has no peers")
        return 0
    print(f"peers in '{args.room}':")
    for p in res["peers"]:
        mark = "online" if p["online"] else "offline"
        device = f" @{p['device']}" if p.get("device") else ""
        note = f" ({p['note']})" if p["note"] else ""
        print(f"- {p['name']}{device}{note} [{mark}]")
    return 0


def cmd_send(args: argparse.Namespace) -> int:
    cfg = load_config()
    if is_local_key(args.room):
        # same error messages as the CF server (src/index.ts send); the local
        # check order (sender → targets → size) is per the plan brief
        # 文案与 CF 服务端同款；本地校验顺序（sender → targets → size）按 brief
        _require_local_entry(cfg, args.room)
        room = local_room_name(args.room)
        db_path = local_db_path()
        # entry present but room gone from the db (file deleted / rolled back):
        # report closed like wait does instead of recreating the db
        # config 有条目但 db 房间已不在：按 closed 报错，不重建 db 写孤儿行
        store = LocalStore(db_path) if db_path.exists() else None
        if store is None or not store.has_room(room):
            print("error: room closed by its owner", file=sys.stderr)
            return 2
        # CF trims from/to items and text server-side (str()); mirror it here
        # CF 在服务端对 from/to/text 统一 trim（str()），本地同款
        text = args.message
        if not text and not sys.stdin.isatty():
            text = sys.stdin.read().strip()
        text = text.strip()
        if not text:
            sys.exit("empty message")
        sender = args.sender.strip()
        if not is_valid_peer_name(sender):
            sys.exit("invalid sender name")
        targets = [t.strip() for t in args.to.split(",") if t.strip()]
        if not targets:
            sys.exit("missing target")
        for t in targets:
            if t != "all" and not is_valid_peer_name(t):
                sys.exit(f"invalid target: {t}")
        if len(text.encode("utf-8")) > MAX_MESSAGE_BYTES:
            sys.exit("message too large")
        msgs = store.send(room, sender, targets, text)
        ids = ", ".join(str(m["id"]) for m in msgs)
        print(f"sent to {args.to} (id {ids})")
        return 0
    text = args.message
    if not text and not sys.stdin.isatty():
        text = sys.stdin.read().strip()
    if not text:
        sys.exit("empty message")
    res = api(
        cfg["server"],
        f"/api/rooms/{args.room}/send",
        method="POST",
        token=need_token(cfg, args.room, args.token),
        body={"from": args.sender, "to": args.to, "text": text},
    )
    ids = ", ".join(str(m["id"]) for m in res["messages"])
    print(f"sent to {args.to} (id {ids})")
    return 0


def cmd_history(args: argparse.Namespace) -> int:
    cfg = load_config()
    if is_local_key(args.room):
        _require_local_entry(cfg, args.room)
        if not is_valid_peer_name(args.me):  # CF history validates me (index.ts)
            sys.exit("invalid peer name")
        msgs = LocalStore(local_db_path()).history(
            local_room_name(args.room), me=args.me, after=args.after, limit=args.limit
        )
        for m in msgs:
            print(fmt_msg(m))
        return 0
    query = f"?me={args.me}&after={args.after}&limit={args.limit}"
    res = api(
        cfg["server"],
        f"/api/rooms/{args.room}/history{query}",
        token=need_token(cfg, args.room, args.token),
    )
    for m in res["messages"]:
        print(fmt_msg(m))
    return 0


def cmd_leave(args: argparse.Namespace) -> int:
    cfg = load_config()
    if is_local_key(args.room):
        _require_local_entry(cfg, args.room)
        if not is_valid_peer_name(args.me):
            sys.exit("invalid peer name")
        room = local_room_name(args.room)
        LocalStore(local_db_path()).leave(room, args.me)
        print(f"left '{room}' ({args.me})")
        return 0
    api(
        cfg["server"],
        f"/api/rooms/{args.room}/leave",
        method="POST",
        token=need_token(cfg, args.room, args.token),
        body={"name": args.me},
    )
    print(f"left '{args.room}' ({args.me})")
    return 0


async def _wait(
    server: str, room: str, token: str, name: str, cursor: int, instance: str | None, timeout: int
) -> tuple[list[dict], dict]:
    import websockets

    ws_url = server.replace("https://", "wss://").replace("http://", "ws://").rstrip("/")
    msgs: list[dict] = []
    ready: dict = {}
    deadline = time.monotonic() + timeout if timeout > 0 else None
    async with websockets.connect(
        f"{ws_url}/ws/{room}", max_size=1 << 20, user_agent_header=USER_AGENT
    ) as ws:
        await ws.send(
            json.dumps({"type": "hello", "token": token, "name": name, "cursor": cursor, "instance": instance})
        )
        while True:
            limit = 0.3 if msgs else (None if deadline is None else max(0.1, deadline - time.monotonic()))
            if limit is not None and limit <= 0:
                break
            try:
                raw = await asyncio.wait_for(ws.recv(), timeout=limit)
            except asyncio.TimeoutError:
                break
            frame = json.loads(raw)
            if frame["type"] == "closed":
                raise RuntimeError("room closed by its owner")
            if frame["type"] == "error":
                raise RuntimeError(frame.get("error", "server error"))
            if frame["type"] == "ready":
                ready = frame
            elif frame["type"] == "message":
                msgs.append(frame)
    return msgs, ready


def _wait_local(args: argparse.Namespace) -> int:
    key = args.room
    room = local_room_name(key)
    with config_session() as cfg:
        entry = cfg["rooms"].get(key)
    if entry is None:
        # 条目缺失照旧报「先 join」（spec §5.2，与 CF wait 的 need_token 同位置语义）
        print(
            f"no local room for '{args.room}'; "
            "run: agmsg-cf join --room <room> --local --name <you>",
            file=sys.stderr,
        )
        return 1
    if not is_valid_peer_name(args.me):  # CF wait validates me on hello (index.ts)
        sys.exit("invalid peer name")
    # entry check precedes any db access: a typo must not create the db file
    # 条目检查先于任何 db 操作（test_missing_room 钉死），不能顺手建出 db 文件
    db = LocalStore(local_db_path())
    cursor = entry.get("peers", {}).get(args.me, {}).get("cursor") or 0
    if not db.has_room(room):
        print("error: room closed by its owner", file=sys.stderr)
        return 2
    oldest = db.min_seq(room)
    if cursor > 0 and oldest > 0 and cursor < oldest - 1:
        print("WARNING: 这个房间的部分历史已被清理，补投可能不完整。", file=sys.stderr)
    msgs: list[dict] = []
    after = cursor
    deadline = time.monotonic() + args.timeout if args.timeout > 0 else None
    last_touch = 0.0
    while not msgs:
        while True:  # drain：按批次拉到追平（对齐 CF replay 的循环批次，>500 积压一次取完）
            batch = db.wait_batch(room, args.me, after)
            if not batch:
                break
            msgs.extend(batch)
            after = batch[-1]["id"]
            if len(batch) < MAX_HISTORY_LIMIT:
                break
        if msgs:
            break
        if not db.has_room(room):
            print("error: room closed by its owner", file=sys.stderr)
            return 2
        now = time.monotonic()
        if now - last_touch >= 5.0:
            db.touch(room, args.me)
            last_touch = now
        if deadline is not None and time.monotonic() >= deadline:
            break
        time.sleep(0.3)
    printed = max((m["id"] for m in msgs), default=cursor)
    with config_session() as cfg2:
        peers = cfg2["rooms"].setdefault(key, {}).setdefault("peers", {})
        prev = peers.get(args.me, {}).get("cursor") or 0
        peers.setdefault(args.me, {})["cursor"] = max(prev, printed)
    if not msgs:
        print(f"TIMEOUT: no new messages for '{args.me}' in room '{args.room}' after {args.timeout}s.")
        return 0
    for m in msgs:
        print(fmt_msg(m))
    return 0


def cmd_wait(args: argparse.Namespace) -> int:
    if is_local_key(args.room):
        return _wait_local(args)
    cfg = load_config()
    token = need_token(cfg, args.room, args.token)
    cursor = peer_cursor(cfg, args.room, args.me)
    if cursor is None:
        cursor = 0
    instance = room_entry(cfg, args.room).get("instance")
    try:
        msgs, ready = asyncio.run(
            _wait(cfg["server"], args.room, token, args.me, cursor, instance, args.timeout)
        )
    except Exception as err:
        print(f"error: {err}", file=sys.stderr)
        return 2
    if ready.get("truncated"):
        print("WARNING: 这个房间的部分历史已被清理，补投可能不完整。", file=sys.stderr)
    if ready.get("reset"):
        cursor = ready.get("maxId", cursor)
    printed = max((m["id"] for m in msgs), default=cursor)
    with config_session() as cfg2:
        entry = room_entry(cfg2, args.room)
        if ready.get("instance"):
            entry["instance"] = ready["instance"]
        peers = entry.setdefault("peers", {})
        prev = peers.get(args.me, {}).get("cursor") or 0
        peers.setdefault(args.me, {})["cursor"] = max(prev, printed)
    if not msgs:
        print(f"TIMEOUT: no new messages for '{args.me}' in room '{args.room}' after {args.timeout}s.")
        return 0
    for m in msgs:
        print(fmt_msg(m))
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="agmsg-cf")
    sub = p.add_subparsers(dest="cmd", required=True)

    q = sub.add_parser("login", help="save server and key to config")
    q.add_argument("--server", default=None)
    q.add_argument("--key", default=None)
    q.set_defaults(func=cmd_login)

    q = sub.add_parser("key", help="manage authorized keys (master only)")
    ks = q.add_subparsers(dest="key_cmd", required=True)
    kc = ks.add_parser("create")
    kc.add_argument("--label", required=True)
    kc.add_argument("--ttl", default="1d", help="key lifetime: 30m, 12h, 7d, or never (default 1d)")
    ks.add_parser("list")
    kr = ks.add_parser("revoke")
    kr.add_argument("--id", default=None)
    kr.add_argument("--all", action="store_true")
    q.set_defaults(func=cmd_key)

    q = sub.add_parser("create", help="create a room")
    q.add_argument("--name", required=True)
    q.add_argument("--local", action="store_true", help="create a local room on this machine (no server, no token)")
    q.add_argument("--purpose", default="", help="what this room is for; shown in the invite")
    q.add_argument("--contact", default="", help="peer newcomers should greet first (e.g. your own name)")
    q.set_defaults(func=cmd_create)

    q = sub.add_parser("rotate", help="rotate the room token and print it once")
    q.add_argument("--room", required=True)
    q.set_defaults(func=cmd_rotate)

    q = sub.add_parser("close", help="delete a room")
    q.add_argument("--room", required=True)
    q.set_defaults(func=cmd_close)

    q = sub.add_parser("join", help="join a room")
    q.add_argument("--room", required=True)
    q.add_argument("--token", default=None)
    q.add_argument("--local", action="store_true", help="join a local room on this machine (no token needed)")
    q.add_argument("--name", required=True)
    q.add_argument("--note", default="")
    q.add_argument("--device", default=socket.gethostname())
    q.set_defaults(func=cmd_join)

    q = sub.add_parser("who", help="list peers")
    q.add_argument("--room", required=True)
    q.add_argument("--token", default=None)
    q.set_defaults(func=cmd_who)

    q = sub.add_parser("send", help="send a message")
    q.add_argument("--room", required=True)
    q.add_argument("--from", dest="sender", required=True)
    q.add_argument("--to", required=True)
    q.add_argument("--token", default=None)
    q.add_argument("message", nargs="?", default="")
    q.set_defaults(func=cmd_send)

    q = sub.add_parser("history", help="read messages")
    q.add_argument("--room", required=True)
    q.add_argument("--me", required=True)
    q.add_argument("--after", type=int, default=0)
    q.add_argument("--limit", type=int, default=100)
    q.add_argument("--token", default=None)
    q.set_defaults(func=cmd_history)

    q = sub.add_parser("wait", help="block until a message arrives")
    q.add_argument("--room", required=True)
    q.add_argument("--me", required=True)
    q.add_argument("--timeout", type=int, default=600)
    q.add_argument("--token", default=None)
    q.set_defaults(func=cmd_wait)

    q = sub.add_parser("leave", help="remove yourself from the room")
    q.add_argument("--room", required=True)
    q.add_argument("--me", required=True)
    q.add_argument("--token", default=None)
    q.set_defaults(func=cmd_leave)

    return p


def main() -> int:
    args = build_parser().parse_args()
    try:
        return args.func(args)
    except (HttpError, LocalRoomExists, sqlite3.OperationalError) as err:
        print(f"error: {err}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())