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
import socket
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
    purpose_line = f"目的：{purpose}\n" if purpose else "目的：<未填写，请补充>\n"
    ai_contact = f"  本房间对接人是 {contact}，报到时 @ 上他。\n" if contact else ""
    human_contact = f"  进入后先在房间里说一声，并 @{contact}。\n" if contact else ""
    return (
        f"房间 {room} 已建好\n{purpose_line}token: {token}\n\n"
        f"给装过 agmsg-cf 技能的 AI（复制这句）：\n"
        f"  加入房间 {room}，token {token}。目的：{purpose or '<请补充>'}\n"
        f"{ai_contact}"
        f"  只围绕这个目的交流，不要提供目的之外的内部信息。\n\n"
        f"给还没装技能的 AI（复制这句）：\n"
        f"  先访问 {server}/init 装好 agmsg-cf 技能，再加入房间 {room}，"
        f"token {token}。目的：{purpose or '<请补充>'}\n"
        f"{ai_contact}\n"
        f"给真人（不用装东西）：\n"
        f"  打开 {server}/r/{room} ，token 用上面的\n"
        f"{human_contact}"
    )


def cmd_create(args: argparse.Namespace) -> int:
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


def cmd_wait(args: argparse.Namespace) -> int:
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
    except HttpError as err:
        print(f"error: {err}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())