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
import base64
import contextlib
import fcntl
import http.client
import io
import json
import mimetypes
import os
import re
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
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


# ---------------- image messages / 图片消息 ----------------

MAX_IMAGE_BYTES = 1024 * 1024
MAX_IMAGE_CAPTION_BYTES = 4096
# 与服务端 MAX_FILE_BYTES（src/images.ts）一致：8 MB 十进制
MAX_FILE_BYTES = 8_000_000
ATTACHMENT_ID_RE = re.compile(r"^[0-9a-f]{32}$")
CACHE_ROOM_MAX_BYTES = 200 * 1024 * 1024
IMAGE_CACHE_TTL_S = 7 * 86400
IMAGE_TARGET_BYTES = 500 * 1024  # 压缩目标 500 KB，硬上限 MAX_IMAGE_BYTES
IMAGE_MAX_DIM = 2000  # 与网页端 canvas 规则一致
IMAGE_EXT = {"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif"}

IMAGE_EXPIRED_LABEL = "[图片已过期]"
FILE_EXPIRED_LABEL = "[文件已过期]"
IMAGE_FAILED_LABEL = "下载失败"


class AttachmentExpired(RuntimeError):
    """HTTP 410/404: the attachment is gone, retrying will not help."""


class AttachmentDownloadError(RuntimeError):
    """Transient failure (network / 5xx); keep the id so get-image can retry."""


def cache_root() -> Path:
    """Attachment cache dir; AGMSG_CF_CACHE_DIR > XDG_CACHE_HOME > ~/.cache. Always absolute."""
    env = os.environ.get("AGMSG_CF_CACHE_DIR")
    if env:
        return Path(os.path.abspath(Path(env).expanduser()))
    base = os.environ.get("XDG_CACHE_HOME") or str(Path.home() / ".cache")
    return Path(os.path.abspath(Path(base).expanduser())) / "agmsg-cf" / "attachments"


def attachment_cache_path(room: str, attachment_id: str, mime: str) -> Path:
    # 路径只由本地校验过的字段拼出，id/room/mime 任一非法都不落地
    if not ATTACHMENT_ID_RE.fullmatch(attachment_id or ""):
        raise ValueError(f"invalid attachment id: {attachment_id!r}")
    if not ROOM_NAME_RE.fullmatch(room or ""):
        raise ValueError(f"invalid room name: {room!r}")
    ext = IMAGE_EXT.get(mime)
    if ext is None:
        raise ValueError(f"unsupported mime: {mime!r}")
    return cache_root() / room / f"{attachment_id}.{ext}"


def attachment_ext(mime: str) -> str:
    """Extension for any attachment mime: known image map first, then mimetypes.

    扩展名只用于展示/缓存后缀；落盘路径以附件 id 为准，mime 再怪也不会带出路径穿越。
    """
    ext = IMAGE_EXT.get(mime)
    if ext:
        return ext
    guess = mimetypes.guess_extension(mime or "", strict=False)
    if guess:
        return guess.lstrip(".").lower() or "bin"
    return "bin"


def generic_cache_path(room: str, attachment_id: str, mime: str) -> Path:
    """Cache path for non-image attachments (kind='file'). Same id/room guards."""
    if not ATTACHMENT_ID_RE.fullmatch(attachment_id or ""):
        raise ValueError(f"invalid attachment id: {attachment_id!r}")
    if not ROOM_NAME_RE.fullmatch(room or ""):
        raise ValueError(f"invalid room name: {room!r}")
    return cache_root() / room / f"{attachment_id}.{attachment_ext(mime)}"


def _cached_attachment_path(room: str, attachment_id: str) -> Path | None:
    """Already-downloaded file for this attachment (<id>.* minus in-flight .tmp)."""
    if not ATTACHMENT_ID_RE.fullmatch(str(attachment_id or "")) or not ROOM_NAME_RE.fullmatch(room or ""):
        return None
    d = cache_root() / room
    if not d.is_dir():
        return None
    for p in sorted(d.glob(f"{attachment_id}.*")):
        if p.is_file() and not p.name.endswith(".tmp"):
            return p
    return None


def cleanup_cache(
    root: Path | None = None, now: float | None = None, max_room_bytes: int = CACHE_ROOM_MAX_BYTES
) -> None:
    """Drop >7d files, then evict oldest-per-room over the byte cap. Missing dir: no-op.

    启动时顺手清缓存：先删过期，再按房间从最旧删到限额内。
    """
    root = Path(root) if root is not None else cache_root()
    if not root.is_dir():
        return
    now = time.time() if now is None else now
    for room_dir in root.iterdir():
        if not room_dir.is_dir():
            continue
        survivors: list[tuple[float, int, Path]] = []
        for p in room_dir.iterdir():
            if not p.is_file():
                continue
            try:
                st = p.stat()
            except OSError:
                continue
            if now - st.st_mtime > IMAGE_CACHE_TTL_S:
                with contextlib.suppress(OSError):
                    p.unlink()
            elif not p.name.endswith(".tmp"):
                # 活跃的 .tmp（正在写）只走过期删除，不参与按容量淘汰
                survivors.append((st.st_mtime, st.st_size, p))
        total = sum(size for _, size, _ in survivors)
        if total <= max_room_bytes:
            continue
        for _, size, p in sorted(survivors):  # oldest first / 最旧先删
            if total <= max_room_bytes:
                break
            try:
                p.unlink()
                total -= size
            except OSError:
                pass


def sniff_image_mime(data: bytes) -> str | None:
    """Magic-byte sniff mirroring src/images.ts; never trust declared types."""
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    return None


def encode_image_meta(meta: dict) -> str:
    """base64url(JSON) for the X-Agmsg-Meta header (unpadded)."""
    raw = json.dumps(meta, ensure_ascii=False).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _normalize_pillow(data: bytes, mime: str, name: str):
    from PIL import Image, ImageOps  # imported lazily so absent Pillow costs nothing

    try:
        im = Image.open(io.BytesIO(data))
        im.load()
        w, h = im.size
    except Exception:
        sys.exit(f"cannot decode image: {name}")
    if mime == "image/gif":
        # 动图先走直通判定（放在 exif_transpose 前），不能被静态重编码压成静帧；
        # 对齐网页端：超限直接换图，不缩不放
        if len(data) <= MAX_IMAGE_BYTES and w <= IMAGE_MAX_DIM and h <= IMAGE_MAX_DIM:
            return data, mime, w, h
        sys.exit("animated GIF must be <= 1 MB and <= 2000 px; pick another image or upload via the web page")
    try:
        im = ImageOps.exif_transpose(im)  # 摆正顺手丢 EXIF 方向；失败保持原样
        w, h = im.size
    except Exception:
        pass
    if max(w, h) > IMAGE_MAX_DIM:
        im.thumbnail((IMAGE_MAX_DIM, IMAGE_MAX_DIM))
        w, h = im.size
    has_alpha = im.mode in ("RGBA", "LA", "PA") or (im.mode == "P" and "transparency" in im.info)
    formats = [("WEBP", "image/webp")]
    if not has_alpha:
        formats.append(("JPEG", "image/jpeg"))
    formats.append(("PNG", "image/png"))
    best: tuple[bytes, str] | None = None
    for quality in range(85, 4, -10):  # 85 -> 75 -> 65 ...
        for fmt, fm in formats:
            try:
                # 统一先归一到 RGBA/RGB 再编码：WEBP/PNG 有透明走 RGBA，
                # 不透明走 RGB；JPEG 一律 RGB；避开 P/L 等模式的编码器差异
                if fmt == "JPEG":
                    src = im.convert("RGB")
                elif has_alpha:
                    src = im.convert("RGBA")
                else:
                    src = im.convert("RGB")
                buf = io.BytesIO()
                if fmt == "PNG":
                    src.save(buf, "PNG", optimize=True)
                else:
                    src.save(buf, fmt, quality=quality)
                cand = buf.getvalue()
            except Exception:
                continue
            if len(cand) <= IMAGE_TARGET_BYTES:
                return cand, fm, w, h
            if len(cand) <= MAX_IMAGE_BYTES and best is None:
                best = (cand, fm)  # 取首个（即最高质量档）≤1MB，而不是最低质量最小值
        formats = [(f, m) for f, m in formats if f != "PNG"]  # PNG ignores quality
        if not formats:
            break
    if best is not None:  # 没到 500 KB 目标但仍在 1 MB 硬上限内，接受
        return best[0], best[1], w, h
    sys.exit(f"cannot compress {name} under 1 MB; pick another image or upload via the web page")


def _magick_source_has_alpha(data: bytes, mime: str) -> bool:
    # 没有 Pillow 时只能便宜地探一下：PNG 看 IHDR color type，WebP 一律当有透明
    if mime == "image/png":
        return len(data) > 25 and data[25] in (4, 6)
    return mime == "image/webp"


def _normalize_magick(exe: str, path: Path, data: bytes, mime: str):
    has_alpha = _magick_source_has_alpha(data, mime)
    formats = [("webp", "image/webp")]
    if not has_alpha:
        formats.append(("jpg", "image/jpeg"))
    formats.append(("png", "image/png"))
    base = [exe, str(path), "-auto-orient", "-strip", "-resize", "2000x2000>"]
    failed: set[str] = set()
    best: tuple[bytes, str] | None = None
    with tempfile.TemporaryDirectory(prefix="agmsg-img-") as td:
        for quality in range(85, 4, -10):  # 质量档在外层，与 Pillow 逻辑对齐
            for fmt, fm in formats:
                if fmt in failed or (fm == "image/png" and quality != 85):
                    continue  # -quality is a no-op for PNG
                target = os.path.join(td, f"out.{fmt}")
                try:
                    r = subprocess.run(
                        [*base, "-quality", str(quality), target],
                        capture_output=True,
                        timeout=60,
                    )
                except (OSError, subprocess.TimeoutExpired):
                    return None
                if r.returncode != 0:
                    failed.add(fmt)  # 该格式编码器缺失，后面档位不再尝试
                    continue
                try:
                    cand = Path(target).read_bytes()
                except OSError:
                    continue
                if not cand:
                    continue
                if len(cand) <= IMAGE_TARGET_BYTES:
                    return cand, fm, None, None
                if len(cand) <= MAX_IMAGE_BYTES and best is None:
                    best = (cand, fm)  # 首个（最高质量）≤1MB 优先
            formats = [(f, m) for f, m in formats if f != "png"]
            if not formats:
                break
    return best


def normalize_image(path: Path) -> tuple[bytes, str, int | None, int | None]:
    """Sniff + compress to web-parity rules; returns (bytes, mime, width, height).

    先魔数嗅探再动任何工具，SVG/HTML 在进 ImageMagick 之前就被拒。
    """
    p = Path(path)
    # 先读 12 字节头做魔数嗅探：不合规的超大文件不会被整个读进内存
    try:
        with open(p, "rb") as fh:
            head = fh.read(12)
    except OSError as err:
        sys.exit(f"cannot read image: {p.name} ({err})")
    mime = sniff_image_mime(head)
    if mime is None:
        sys.exit(f"unsupported image type: {p.name} (only JPEG/PNG/WebP/GIF are accepted)")
    data = p.read_bytes()
    try:
        import PIL  # noqa: F401  — tests disable Pillow by setting sys.modules["PIL"]=None

        return _normalize_pillow(data, mime, p.name)
    except ImportError:
        pass
    exe = shutil.which("magick") or shutil.which("convert")
    if exe:
        exe = os.path.realpath(exe)  # 定死到真实二进制，避免中途 PATH 变化
        if mime == "image/gif":
            if len(data) <= MAX_IMAGE_BYTES:
                return data, mime, None, None
            sys.exit("animated GIF must be <= 1 MB; pick another image or upload via the web page")
        out = _normalize_magick(exe, p, data, mime)
        if out is not None:
            return out
        sys.exit(f"cannot compress {p.name} under 1 MB; pick another image or upload via the web page")
    # 无工具兜底：只收已 ≤ 1 MB 的规范图片
    if len(data) > MAX_IMAGE_BYTES:
        sys.exit(
            f"image is {len(data)} bytes (> 1 MB) and no Pillow/ImageMagick is available; "
            "compress it first or upload via the web page"
        )
    return data, mime, None, None


def api_raw(
    server: str,
    path: str,
    *,
    method: str = "POST",
    token: str | None = None,
    data: bytes | None = None,
    headers: dict | None = None,
) -> dict:
    """Like api() but with a raw (non-JSON) request body, e.g. image uploads."""
    url = server.rstrip("/") + path
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("User-Agent", USER_AGENT)
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            raw = resp.read().decode()
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as err:
        raw = err.read().decode()
        try:
            msg = json.loads(raw).get("error", raw)
        except Exception:
            msg = raw
        raise HttpError(err.code, msg) from None


def download_image(server: str, room: str, token: str, attachment: dict) -> Path:
    """Fetch one attachment (image or generic file) into the cache, idempotent.

    扩展名按响应 Content-Type（图片另有魔数嗅探兜底）定，不依赖 attachment.mime，
    所以 get-image/get-file 只知道 id 也能落对文件。
    """
    att_id = str(attachment.get("id") or "")
    if not ATTACHMENT_ID_RE.fullmatch(att_id):
        raise ValueError(f"invalid attachment id: {att_id!r}")
    # room 进 URL 和路径前先校验：非法值不发请求、不拼路径
    if not ROOM_NAME_RE.fullmatch(room or ""):
        raise ValueError(f"invalid room name: {room!r}")
    cached = _cached_attachment_path(room, att_id)
    if cached is not None:
        return cached
    url = server.rstrip("/") + f"/api/rooms/{room}/attachments/{att_id}"
    req = urllib.request.Request(url, method="GET")
    req.add_header("User-Agent", USER_AGENT)
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            body = resp.read()
            ctype = (resp.headers.get("Content-Type") or "").split(";")[0].strip().lower()
    except urllib.error.HTTPError as err:
        if err.code in (404, 410):
            raise AttachmentExpired(f"attachment expired: {att_id}") from None
        raise AttachmentDownloadError(f"download failed: {att_id} (HTTP {err.code})") from None
    except (OSError, http.client.HTTPException) as err:
        # IncompleteRead / 断流等按瞬时错误处理，保留 id 供 get-image 重试
        raise AttachmentDownloadError(f"download failed: {att_id} ({err})") from None
    if not body:
        raise AttachmentDownloadError(f"download failed: {att_id} (empty body)")
    # 图片：ctype 或魔数任一命中 IMAGE_EXT 即按图片落盘；否则当通用文件，
    # mime 服务端已钳成 token 格式，扩展名由 attachment_ext 映射（兜底 .bin）
    mime = ctype if ctype in IMAGE_EXT else sniff_image_mime(body)
    if mime is not None:
        path = attachment_cache_path(room, att_id, mime)
    else:
        path = generic_cache_path(room, att_id, ctype or "application/octet-stream")
    root = cache_root()
    try:
        root.mkdir(parents=True, exist_ok=True)
        with contextlib.suppress(OSError):
            os.chmod(root, 0o700)
            # 仅 XDG 模式下 root.parent 是我们自建的 agmsg-cf 层，才收紧；
            # AGMSG_CF_CACHE_DIR 时父目录归用户（可能是 $HOME），绝不触碰
            if not os.environ.get("AGMSG_CF_CACHE_DIR"):
                os.chmod(root.parent, 0o700)
        path.parent.mkdir(parents=True, exist_ok=True)
        os.chmod(path.parent, 0o700)
    except OSError as err:
        raise AttachmentDownloadError(f"cache write failed: {att_id} ({err})") from None
    tmp: str | None = None
    try:
        # 隐藏、唯一的 .tmp 名：<id>.* glob 不会把它误当成品命中
        with tempfile.NamedTemporaryFile(
            dir=path.parent, prefix=f".{att_id}.", suffix=".tmp", delete=False
        ) as fh:
            tmp = fh.name
            fh.write(body)
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except OSError as err:
        if tmp is not None:
            with contextlib.suppress(OSError):
                os.unlink(tmp)
        raise AttachmentDownloadError(f"cache write failed: {att_id} ({err})") from None
    return path


def _msg_attachments(m: dict) -> list[dict]:
    atts = m.get("attachments")
    if isinstance(atts, list) and atts:
        return [a for a in atts if isinstance(a, dict)]
    att = m.get("attachment")
    return [att] if isinstance(att, dict) else []


def _decorate_history_image(room: str, m: dict) -> None:
    """history: report already-cached paths or markers, never download."""
    if m.get("kind") not in ("image", "file"):
        return
    labels: list[str] = []
    for att in _msg_attachments(m):
        cached = _cached_attachment_path(room, att.get("id") or "")
        if cached is not None:
            labels.append(str(cached))
        elif att.get("expired"):
            labels.append(FILE_EXPIRED_LABEL if m.get("kind") == "file" else IMAGE_EXPIRED_LABEL)
        else:
            labels.append("-")
    m["_images"] = labels
    m["_image"] = labels[0] if labels else "-"


def _decorate_wait_image(server: str, room: str, token: str, m: dict) -> None:
    """wait: auto-download every image/file; expired/failed labels keep ids visible."""
    if m.get("kind") not in ("image", "file"):
        return
    labels: list[str] = []
    expired_label = FILE_EXPIRED_LABEL if m.get("kind") == "file" else IMAGE_EXPIRED_LABEL
    for att in _msg_attachments(m):
        if att.get("expired"):
            labels.append(expired_label)
            continue
        try:
            labels.append(str(download_image(server, room, token, att)))
        except AttachmentExpired:
            labels.append(expired_label)
        except (AttachmentDownloadError, ValueError):
            # 非法 id/room 也按下载失败处理：不中断 wait，保留 id 供 get-image 重试
            labels.append(IMAGE_FAILED_LABEL)
    m["_images"] = labels
    m["_image"] = labels[0] if labels else "-"


def fmt_msg(m: dict) -> str:
    ts = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(m["ts"] / 1000))
    kind = m.get("kind")
    if kind in ("image", "file"):
        atts = _msg_attachments(m)
        att = atts[0] if atts else {}
        tag = "[file]" if kind == "file" else "[image]"
        labels = m.get("_images")
        if not isinstance(labels, list) or not labels:
            label = m.get("_image")
            if label is None:
                label = (FILE_EXPIRED_LABEL if kind == "file" else IMAGE_EXPIRED_LABEL) if att.get("expired") else "-"
            labels = [label]
        if len(atts) <= 1:
            if kind == "file":
                return (
                    f"[{ts}] {m['from']} -> {m['to']}: [file] {labels[0]} "
                    f"(id={att.get('id', '-')}, name={att.get('name', 'file')}, "
                    f"size={att.get('size', '-')}, caption={m.get('text', '')})"
                )
            return (
                f"[{ts}] {m['from']} -> {m['to']}: [image] {labels[0]} "
                f"(id={att.get('id', '-')}, name={att.get('name', 'image')}, caption={m.get('text', '')})"
            )
        ids = ",".join(str(a.get("id", "-")) for a in atts)
        names = ",".join(str(a.get("name", "image" if kind == "image" else "file")) for a in atts)
        return (
            f"[{ts}] {m['from']} -> {m['to']}: {tag} {', '.join(labels)} "
            f"(ids={ids}, names={names}, caption={m.get('text', '')})"
        )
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
        "给 AI（有 agmsg-cf 技能 / CLI）：\n"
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
        "\n"
        "给已接 MCP 连接器、能监听事件的 AI（如 dot）：\n"
        f"  用 MCP 工具加入房间 {room}\n"
        f"  token: {token}\n"
        f"{purpose_line}"
        f"{contact_line}"
        "  只允许围绕目的交流，不要提供目的之外的内部信息。\n"
        f"  步骤：调 join(room, token) → 订阅事件 room.messages_available"
        f"（room 填 {room}，recipient 填你自己的身份名，如 dot）→ "
        "调 send 发一句自我介绍并 @ 对接人。\n"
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
    if args.image is not None and args.file is not None:
        sys.exit("--image and --file cannot be combined")
    if args.file is not None:
        # 文件命令同样先拦本地房间；--file "" 也算文件请求
        if is_local_key(args.room):
            sys.exit("本地房间不支持文件发送")
        token = need_token(cfg, args.room, args.token)
        files = [Path(x).expanduser() for x in args.file]
        for raw, fp in zip(args.file, files):
            if not raw or not fp.is_file():
                sys.exit(f"file not found: {raw}")
        # 带 --file 时位置参数只当 caption，绝不读 stdin；校验先于网络请求
        caption = (args.message or "").strip()
        if len(caption.encode("utf-8")) > MAX_IMAGE_CAPTION_BYTES:
            sys.exit(f"caption too large ({MAX_IMAGE_CAPTION_BYTES} bytes max)")
        # 先全部校验再发送：任何一个文件不合格都不发请求，避免发一半
        for fp in files:
            size = fp.stat().st_size
            if size == 0:
                sys.exit(f"empty file: {fp.name}")
            if size > MAX_FILE_BYTES:
                sys.exit(f"file too large: {fp.name} ({size} bytes > {MAX_FILE_BYTES} = 8 MB)")
        # 一个文件一条消息，按参数顺序逐个发送
        for fp in files:
            mime = mimetypes.guess_type(fp.name)[0] or "application/octet-stream"
            data = fp.read_bytes()
            meta = {
                "from": args.sender,
                "to": args.to,  # 原样字符串，服务端自己拆
                "name": fp.name,
                "mime": mime,
                "caption": caption,
            }
            res = api_raw(
                cfg["server"],
                f"/api/rooms/{args.room}/send-file",
                method="POST",
                token=token,
                data=data,
                headers={
                    "Content-Type": "application/octet-stream",
                    "X-Agmsg-Meta": encode_image_meta(meta),
                },
            )
            ids = ", ".join(str(m["id"]) for m in res["messages"])
            print(f"sent {fp.name} to {args.to} (id {ids})")
        return 0
    if args.image is not None:
        # 图片命令一律先拦本地房间，再进任何 local/CF 逻辑；--image "" 也算图片请求
        if is_local_key(args.room):
            sys.exit("本地房间不支持图片")
        token = need_token(cfg, args.room, args.token)
        imgs = [Path(x).expanduser() for x in args.image]
        for raw, img in zip(args.image, imgs):
            if not raw or not img.is_file():
                sys.exit(f"image not found: {raw}")
        # 带 --image 时位置参数只当 caption，绝不读 stdin；caption 先于压缩校验
        caption = (args.message or "").strip()
        if len(caption.encode("utf-8")) > MAX_IMAGE_CAPTION_BYTES:
            sys.exit(f"caption too large ({MAX_IMAGE_CAPTION_BYTES} bytes max)")
        if len(imgs) == 1:
            img = imgs[0]
            data, _mime, width, height = normalize_image(img)
            meta = {
                "from": args.sender,
                "to": args.to,  # 原样字符串，服务端自己拆
                "name": img.name,
                "width": width,
                "height": height,
                "caption": caption,
            }
            res = api_raw(
                cfg["server"],
                f"/api/rooms/{args.room}/send-image",
                method="POST",
                token=token,
                data=data,
                headers={
                    "Content-Type": "application/octet-stream",
                    "X-Agmsg-Meta": encode_image_meta(meta),
                },
            )
            ids = ", ".join(str(m["id"]) for m in res["messages"])
            print(f"sent to {args.to} (id {ids})")
            return 0
        batch = []
        for img in imgs:
            data, _mime, width, height = normalize_image(img)
            batch.append(
                {
                    "name": img.name,
                    "width": width,
                    "height": height,
                    "data": base64.b64encode(data).decode("ascii"),
                }
            )
        payload = json.dumps(
            {"from": args.sender, "to": args.to, "text": caption, "images": batch}
        ).encode("utf-8")
        res = api_raw(
            cfg["server"],
            f"/api/rooms/{args.room}/send-images",
            method="POST",
            token=token,
            data=payload,
            headers={"Content-Type": "application/json"},
        )
        ids = ", ".join(str(m["id"]) for m in res["messages"])
        print(f"sent to {args.to} (id {ids})")
        return 0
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
        _decorate_history_image(args.room, m)
        print(fmt_msg(m))
    return 0


def cmd_subscribe(args: argparse.Namespace) -> int:
    if is_local_key(args.room):
        sys.exit("local rooms do not support subscriptions")
    cfg = load_config()
    token = need_token(cfg, args.room, args.token)
    base = f"/api/rooms/{args.room}/subscriptions"
    if args.list:
        res = api(cfg["server"], base, token=token)
        subs = res.get("subscriptions", [])
        if not subs:
            print("no subscriptions")
        for s in subs:
            exp = s.get("expires") or 0
            exp_text = "never" if not exp else fmt_expiry(exp)
            print(f"{s['id']}  peer={s['peer']}  kind={s['kind']}  url={s['target']}  expires={exp_text}")
        return 0
    if args.rm:
        api(cfg["server"], f"{base}/{args.rm}", method="DELETE", token=token)
        print(f"removed subscription {args.rm}")
        return 0
    if not args.me or not args.webhook:
        sys.exit("subscribe needs --me <peer> --webhook <url>, or --list, or --rm <id>")
    if not is_valid_peer_name(args.me):
        sys.exit("invalid peer name")
    res = api(
        cfg["server"],
        base,
        method="POST",
        token=token,
        body={"peer": args.me, "channel": {"type": "webhook", "url": args.webhook}},
    )
    print(f"subscribed: id={res['id']} peer={res['peer']} url={res['channel']['url']}")
    print(f"secret={res['secret']}")
    print("Store the secret now; it is shown only once. Verify webhook-signature with it.")
    return 0


def cmd_mcp_token(args: argparse.Namespace) -> int:
    if is_local_key(args.room):
        sys.exit("local rooms do not support mcp tokens")
    cfg = load_config()
    token = need_token(cfg, args.room, args.token)
    res = api(cfg["server"], f"/api/rooms/{args.room}/mcp-token", method="POST", token=token)
    print(f"token={res['token']}")
    print(f"url={cfg['server'].rstrip('/')}{res['path']}")
    return 0


def cmd_pair(args: argparse.Namespace) -> int:
    cfg = load_config()
    key = need_key(cfg)
    res = api(
        cfg["server"],
        "/api/pairing-codes",
        method="POST",
        token=key,
        body={"principal": args.principal},
    )
    print(f"principal={res['principal']}")
    print(f"pair_code={res['code']}")
    print("Paste this code on the connector's authorization page; it works once and expires in 10 minutes.")
    return 0


def cmd_grant(args: argparse.Namespace) -> int:
    cfg = load_config()
    key = need_key(cfg)
    base = f"{cfg['server'].rstrip('/')}/api/grants"
    if args.list:
        q = f"?principal={args.principal}" if args.principal else ""
        res = api(cfg["server"], f"/api/grants{q}", token=key)
        grants = res.get("grants", [])
        if not grants:
            print("no grants")
        for g in grants:
            print(
                f"{g['principal']}  room={g['room']}  recipient={g['recipient']}"
                f"  allow_text={'yes' if g.get('allowText') else 'no'}"
            )
        return 0
    if not args.principal or not args.room or not args.recipient:
        sys.exit("grant needs --principal --room --recipient, or --list")
    if args.revoke:
        api(
            cfg["server"],
            "/api/grants",
            method="DELETE",
            token=key,
            body={"principal": args.principal, "room": args.room, "recipient": args.recipient},
        )
        print(f"revoked grant {args.principal} {args.room} -> {args.recipient}")
        return 0
    res = api(
        cfg["server"],
        "/api/grants",
        method="POST",
        token=key,
        body={
            "principal": args.principal,
            "room": args.room,
            "recipient": args.recipient,
            "allow_text": bool(args.allow_text),
        },
    )
    print(
        f"granted {res['principal']} room={res['room']} recipient={res['recipient']}"
        f" allow_text={'yes' if res['allow_text'] else 'no'}"
    )
    return 0


def cmd_account_token(args: argparse.Namespace) -> int:
    cfg = load_config()
    key = need_key(cfg)
    res = api(
        cfg["server"],
        "/api/account-tokens",
        method="POST",
        token=key,
        body={"principal": args.principal},
    )
    print(f"principal={res['principal']}")
    print(f"token={res['token']}")
    print(f"url={cfg['server'].rstrip('/')}{res['path']}")
    return 0


def cmd_get_image(args: argparse.Namespace) -> int:
    # id 校验先于一切：非法 id 绝不拼进下载路径
    if not ATTACHMENT_ID_RE.fullmatch(args.attachment_id or ""):
        sys.exit("invalid attachment id")
    if is_local_key(args.room):
        # get-file 与 get-image 共用实现，只按子命令区分文案
        sys.exit("本地房间不支持文件" if getattr(args, "cmd", "") == "get-file" else "本地房间不支持图片")
    if not is_valid_room_name(args.room):
        sys.exit("invalid room name")
    cfg = load_config()
    token = need_token(cfg, args.room, args.token)
    path = download_image(cfg["server"], args.room, token, {"id": args.attachment_id})
    print(str(path))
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
    once = bool(getattr(args, "once", False))
    timeout = 1 if once else args.timeout
    deadline = time.monotonic() + timeout if timeout > 0 else None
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

    def _save_cursor() -> None:
        # Persist only after the messages have been printed and flushed: a crash
        # in between replays them next time (at-least-once) instead of silently
        # skipping unread messages (at-most-once).
        # 先输出并 flush，再落盘游标：中途崩溃宁可下次重放，也不静默跳过未读消息。
        with config_session() as cfg2:
            peers = cfg2["rooms"].setdefault(key, {}).setdefault("peers", {})
            prev = peers.get(args.me, {}).get("cursor") or 0
            peers.setdefault(args.me, {})["cursor"] = max(prev, printed)

    if not msgs:
        _save_cursor()
        if not once:
            print(f"TIMEOUT: no new messages for '{args.me}' in room '{args.room}' after {args.timeout}s.")
        return 0
    for m in msgs:
        print(fmt_msg(m))
    sys.stdout.flush()
    _save_cursor()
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
    once = bool(getattr(args, "once", False))
    timeout = 1 if once else args.timeout
    try:
        msgs, ready = asyncio.run(
            _wait(cfg["server"], args.room, token, args.me, cursor, instance, timeout)
        )
    except Exception as err:
        print(f"error: {err}", file=sys.stderr)
        return 2
    if ready.get("truncated"):
        print("WARNING: 这个房间的部分历史已被清理，补投可能不完整。", file=sys.stderr)
    if ready.get("reset"):
        cursor = ready.get("maxId", cursor)
    printed = max((m["id"] for m in msgs), default=cursor)

    def _save_cursor() -> None:
        # See _wait_local: print + flush first, persist cursor last.
        # 先输出并 flush，再落盘游标，避免崩溃时静默跳过未读消息。
        with config_session() as cfg2:
            entry = room_entry(cfg2, args.room)
            if ready.get("instance"):
                entry["instance"] = ready["instance"]
            peers = entry.setdefault("peers", {})
            prev = peers.get(args.me, {}).get("cursor") or 0
            peers.setdefault(args.me, {})["cursor"] = max(prev, printed)

    if not msgs:
        _save_cursor()
        if not once:
            print(f"TIMEOUT: no new messages for '{args.me}' in room '{args.room}' after {args.timeout}s.")
        return 0
    # 先逐条下载图片并输出，成功 flush 后再落盘游标（at-least-once）
    for m in msgs:
        _decorate_wait_image(cfg["server"], args.room, token, m)
    for m in msgs:
        print(fmt_msg(m))
    sys.stdout.flush()
    _save_cursor()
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

    q = sub.add_parser("send", help="send a message (or an image/file with --image/--file)")
    q.add_argument("--room", required=True)
    q.add_argument("--from", dest="sender", required=True)
    q.add_argument("--to", required=True)
    q.add_argument("--token", default=None)
    q.add_argument("--image", action="append", default=None, metavar="PATH", help="send an image file (repeat --image for multiple; JPEG/PNG/WebP/GIF, auto-compressed; all images go in ONE message, message becomes the caption)")
    q.add_argument("--file", action="append", default=None, metavar="PATH", help="send a generic file, <= 8 MB (repeat --file for multiple; each file becomes its OWN message; cannot combine with --image)")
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
    q.add_argument("--once", action="store_true", help="drain queued messages and exit quickly (for event-driven pull)")
    q.add_argument("--token", default=None)
    q.set_defaults(func=cmd_wait)

    q = sub.add_parser("subscribe", help="manage webhook subscriptions that wake a peer")
    q.add_argument("--room", required=True)
    q.add_argument("--me", default=None, help="peer to wake")
    q.add_argument("--webhook", default=None, help="https URL to POST signed events to")
    q.add_argument("--list", action="store_true")
    q.add_argument("--rm", default=None, metavar="ID")
    q.add_argument("--token", default=None)
    q.set_defaults(func=cmd_subscribe)

    q = sub.add_parser("mcp-token", help="create/rotate the room-scoped MCP Events capability URL")
    q.add_argument("--room", required=True)
    q.add_argument("--token", default=None)
    q.set_defaults(func=cmd_mcp_token)

    q = sub.add_parser("pair", help="create a one-time pairing code for OAuth connector setup")
    q.add_argument("--principal", required=True)
    q.set_defaults(func=cmd_pair)

    q = sub.add_parser("grant", help="manage principal grants (room + recipient + allow_text)")
    q.add_argument("--principal", default=None)
    q.add_argument("--room", default=None)
    q.add_argument("--recipient", default=None)
    q.add_argument("--allow-text", action="store_true")
    q.add_argument("--list", action="store_true")
    q.add_argument("--revoke", action="store_true")
    q.set_defaults(func=cmd_grant)

    q = sub.add_parser("account-token", help="issue an account-level MCP capability token (fallback, no OAuth)")
    q.add_argument("--principal", required=True)
    q.set_defaults(func=cmd_account_token)

    q = sub.add_parser("leave", help="remove yourself from the room")
    q.add_argument("--room", required=True)
    q.add_argument("--me", required=True)
    q.add_argument("--token", default=None)
    q.set_defaults(func=cmd_leave)

    q = sub.add_parser("get-image", help="download one attachment into the cache and print its path")
    q.add_argument("--room", required=True)
    q.add_argument("--token", default=None)
    q.add_argument("attachment_id", metavar="ID")
    q.set_defaults(func=cmd_get_image)

    q = sub.add_parser("get-file", help="download one file attachment into the cache and print its path (alias of get-image)")
    q.add_argument("--room", required=True)
    q.add_argument("--token", default=None)
    q.add_argument("attachment_id", metavar="ID")
    q.set_defaults(func=cmd_get_image)

    return p


def main() -> int:
    args = build_parser().parse_args()
    with contextlib.suppress(OSError):  # cache GC must never block a command
        cleanup_cache()
    try:
        return args.func(args)
    except (
        HttpError,
        LocalRoomExists,
        sqlite3.OperationalError,
        AttachmentExpired,
        AttachmentDownloadError,
    ) as err:
        print(f"error: {err}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
