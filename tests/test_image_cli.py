"""Tests for the CLI image pipeline: cache, sniff/normalize, send-image,
download, fmt_msg/wait/history wiring, get-image.

CLI 图片链路单测：python3 tests/test_image_cli.py
"""

import base64
import contextlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import unittest.mock  # noqa: F401  (referenced as unittest.mock below)
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "skill" / "scripts"))

import agmsg_cf  # noqa: E402

# Smallest valid 1x1 PNG (same bytes the design tests use).
PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)
GIF = b"GIF89a" + b"\x00" * 50
WEBP = b"RIFF\x00\x00\x00\x00WEBPVP8 " + b"\x00" * 40
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 40
SVG = b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'

ID_A = "0123456789abcdef0123456789abcdef"
ID_B = "abcdef0123456789abcdef0123456789"
ID_C = "11111111111111111111111111111111"
ID_D = "22222222222222222222222222222222"
ID_E = "33333333333333333333333333333333"
ID_F = "44444444444444444444444444444444"

# every stub request lands here: (method, full_path, headers, body)
RECEIVED: list = []


class _StubHandler(BaseHTTPRequestHandler):
    routes: dict = {}  # (method, path_without_query) -> (status, body, headers)

    def _run(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        # HTTP header names are case-insensitive; urllib rewrites our casing
        # (X-Agmsg-Meta -> X-agmsg-meta), so store lowercased keys.
        RECEIVED.append((self.command, self.path, {k.lower(): v for k, v in self.headers.items()}, body))
        path = self.path.split("?")[0]
        resp = self.routes.get((self.command, path))
        if resp is None:
            payload = b'{"error":"no route"}'
            self.send_response(404)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        status, out, hdrs = resp
        self.send_response(status)
        for k, v in hdrs.items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    do_GET = _run
    do_POST = _run

    def log_message(self, *a):  # keep test output pristine
        pass


def start_stub(routes: dict):
    handler = type("BoundStub", (_StubHandler,), {"routes": routes})
    srv = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    url = f"http://127.0.0.1:{srv.server_address[1]}"

    def stop():
        srv.shutdown()
        srv.server_close()
        th.join(timeout=5)

    return url, stop


def decode_meta(header: str) -> dict:
    pad = "=" * (-len(header) % 4)
    return json.loads(base64.urlsafe_b64decode(header + pad).decode("utf-8"))


def base_env(tmp: Path, server: str | None = None) -> dict:
    env = os.environ.copy()
    env.pop("AGMSG_CF_MASTER_KEY", None)
    env["AGMSG_CF_SERVER"] = server or "http://127.0.0.1:1"
    env["AGMSG_CF_CONFIG"] = str(tmp / "config.json")
    env["AGMSG_CF_LOCAL_DB"] = str(tmp / "chat.db")
    env["AGMSG_CF_CACHE_DIR"] = str(tmp / "cache")
    return env


def cli(tmp: Path, *args: str, server: str | None = None, **kw):
    return subprocess.run(
        ["uv", "run", "--quiet", "skill/scripts/agmsg_cf.py", *args],
        cwd=ROOT,
        env=base_env(tmp, server),
        capture_output=True,
        text=True,
        **kw,
    )


class TestCachePath(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self._old_cache = os.environ.get("AGMSG_CF_CACHE_DIR")
        os.environ["AGMSG_CF_CACHE_DIR"] = str(self.tmp / "cache")

    def tearDown(self):
        if self._old_cache is None:
            os.environ.pop("AGMSG_CF_CACHE_DIR", None)
        else:
            os.environ["AGMSG_CF_CACHE_DIR"] = self._old_cache

    def test_builds_expected_path(self):
        cases = {
            "image/png": "png",
            "image/jpeg": "jpg",
            "image/webp": "webp",
            "image/gif": "gif",
        }
        for mime, ext in cases.items():
            p = agmsg_cf.attachment_cache_path("demo", ID_A, mime)
            self.assertEqual(p, self.tmp / "cache" / "demo" / f"{ID_A}.{ext}")

    def test_rejects_bad_room_and_id(self):
        with self.assertRaises(ValueError):
            agmsg_cf.attachment_cache_path("../x", ID_A, "image/png")
        with self.assertRaises(ValueError):
            agmsg_cf.attachment_cache_path("demo", "../x", "image/png")
        with self.assertRaises(ValueError):
            agmsg_cf.attachment_cache_path("demo", "DEADBEEF" * 4, "image/png")
        with self.assertRaises(ValueError):
            agmsg_cf.attachment_cache_path("demo", ID_A, "text/html")

    def test_cache_root_env_priority(self):
        os.environ["AGMSG_CF_CACHE_DIR"] = str(self.tmp / "explicit")
        self.assertEqual(agmsg_cf.cache_root(), self.tmp / "explicit")
        os.environ.pop("AGMSG_CF_CACHE_DIR")
        old_xdg = os.environ.get("XDG_CACHE_HOME")
        os.environ["XDG_CACHE_HOME"] = str(self.tmp / "xdg")
        try:
            self.assertEqual(
                agmsg_cf.cache_root(), self.tmp / "xdg" / "agmsg-cf" / "attachments"
            )
        finally:
            if old_xdg is None:
                os.environ.pop("XDG_CACHE_HOME", None)
            else:
                os.environ["XDG_CACHE_HOME"] = old_xdg
            os.environ["AGMSG_CF_CACHE_DIR"] = str(self.tmp / "cache")


class TestCleanupCache(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.root = self.tmp / "cache"

    def _mk(self, room: str, name: str, size: int, age_s: float) -> Path:
        d = self.root / room
        d.mkdir(parents=True, exist_ok=True)
        p = d / name
        p.write_bytes(b"x" * size)
        t = time.time() - age_s
        os.utime(p, (t, t))
        return p

    def test_fresh_tmp_survives_size_eviction(self):
        # an in-flight .tmp must not be byte-evicted; only the TTL pass touches it
        fresh_tmp = self._mk("demo", f".{ID_A}.xyz.tmp", 50, 60)
        big = self._mk("demo", f"{ID_B}.png", 120, 60)
        old_tmp = self._mk("demo", f".{ID_C}.abc.tmp", 50, 8 * 86400)
        agmsg_cf.cleanup_cache(self.root, max_room_bytes=100)
        self.assertTrue(fresh_tmp.exists())
        self.assertFalse(big.exists())  # over cap -> evicted
        self.assertFalse(old_tmp.exists())  # TTL applies to tmp files too

    def test_age_and_size_and_missing_dir(self):
        self._mk("demo", f"{ID_A}.png", 10, 8 * 86400)  # >7d old -> gone
        fresh = self._mk("demo", f"{ID_B}.png", 10, 60)
        agmsg_cf.cleanup_cache(self.root)
        self.assertFalse((self.root / "demo" / f"{ID_A}.png").exists())
        self.assertTrue(fresh.exists())

        # per-room byte cap: oldest removed first, newest survives
        a = self._mk("big", f"{ID_A}.png", 100, 3 * 86400)
        b = self._mk("big", f"{ID_B}.png", 100, 2 * 86400)
        c = self._mk("big", f"{ID_C}.png", 100, 1 * 86400)
        keep = self._mk("other", f"{ID_D}.png", 100, 2 * 86400)
        agmsg_cf.cleanup_cache(self.root, max_room_bytes=150)
        self.assertFalse(a.exists())
        self.assertFalse(b.exists())
        self.assertTrue(c.exists())
        self.assertTrue(keep.exists())  # cap is per room

        # missing cache directory: silent no-op, nothing created
        ghost = self.tmp / "nope"
        agmsg_cf.cleanup_cache(ghost)
        self.assertFalse(ghost.exists())


class TestSniff(unittest.TestCase):
    def test_magic_cases(self):
        self.assertEqual(agmsg_cf.sniff_image_mime(PNG), "image/png")
        self.assertEqual(agmsg_cf.sniff_image_mime(JPEG), "image/jpeg")
        self.assertEqual(agmsg_cf.sniff_image_mime(GIF), "image/gif")
        self.assertEqual(agmsg_cf.sniff_image_mime(b"GIF87a" + b"\x00" * 10), "image/gif")
        self.assertEqual(agmsg_cf.sniff_image_mime(WEBP), "image/webp")
        self.assertIsNone(agmsg_cf.sniff_image_mime(SVG))
        self.assertIsNone(agmsg_cf.sniff_image_mime(b""))
        self.assertIsNone(agmsg_cf.sniff_image_mime(b"RIFF\x00\x00\x00\x00AVI "))

    def _no_tools(self):
        return (
            unittest.mock.patch.dict(sys.modules, {"PIL": None}),
            unittest.mock.patch.object(agmsg_cf.shutil, "which", return_value=None),
        )

    def test_normalize_no_tools_png_passthrough(self):
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        p = tmp / "shot.png"
        p.write_bytes(PNG)
        a, b = self._no_tools()
        with a, b:
            data, mime, w, h = agmsg_cf.normalize_image(p)
        self.assertEqual(data, PNG)
        self.assertEqual(mime, "image/png")
        self.assertIsNone(w)
        self.assertIsNone(h)

    def test_normalize_no_tools_gif_allowed(self):
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        p = tmp / "anim.gif"
        p.write_bytes(GIF)
        a, b = self._no_tools()
        with a, b:
            data, mime, w, h = agmsg_cf.normalize_image(p)
        self.assertEqual(mime, "image/gif")
        self.assertEqual(data, GIF)

    def test_normalize_rejects_oversize_without_tools(self):
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        p = tmp / "big.png"
        p.write_bytes(PNG + b"\x00" * agmsg_cf.MAX_IMAGE_BYTES)
        a, b = self._no_tools()
        # sys.exit(msg) raises SystemExit(msg); the interpreter only prints it
        # for real, so assert on the exception arg, not on captured stderr
        with a, b, self.assertRaises(SystemExit) as cm:
            agmsg_cf.normalize_image(p)
        self.assertIn("1 MB", str(cm.exception))

    def test_normalize_rejects_svg_before_tool(self):
        # sys.modules PIL=None + which->None: even if a tool existed, the sniff
        # gate must reject SVG/HTML before any rasterizer runs
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        p = tmp / "evil.svg"
        p.write_bytes(SVG)
        a, b = self._no_tools()
        with a, b, self.assertRaises(SystemExit) as cm:
            agmsg_cf.normalize_image(p)
        self.assertIn("unsupported", str(cm.exception))

    def test_constants(self):
        self.assertEqual(agmsg_cf.MAX_IMAGE_BYTES, 1024 * 1024)
        self.assertEqual(agmsg_cf.MAX_IMAGE_CAPTION_BYTES, 4096)
        self.assertTrue(agmsg_cf.ATTACHMENT_ID_RE.fullmatch(ID_A))
        self.assertFalse(agmsg_cf.ATTACHMENT_ID_RE.fullmatch("z" * 32))


class TestEncodeMeta(unittest.TestCase):
    def test_roundtrip(self):
        meta = {
            "from": "cc",
            "to": "agy,bot",
            "name": "shot.png",
            "width": 1,
            "height": None,
            "caption": "你好 hi",
        }
        v = agmsg_cf.encode_image_meta(meta)
        self.assertNotIn("=", v)
        self.assertNotIn("+", v)
        self.assertNotIn("/", v)
        self.assertEqual(decode_meta(v), meta)


class TestSendImage(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        RECEIVED.clear()
        self._old_cache = os.environ.get("AGMSG_CF_CACHE_DIR")
        os.environ["AGMSG_CF_CACHE_DIR"] = str(self.tmp / "cache")
        self.addCleanup(
            lambda: os.environ.__setitem__("AGMSG_CF_CACHE_DIR", self._old_cache)
            if self._old_cache is not None
            else os.environ.pop("AGMSG_CF_CACHE_DIR", None)
        )
        resp = json.dumps(
            {
                "messages": [
                    {
                        "id": 5,
                        "from": "cc",
                        "to": "agy",
                        "text": "hi",
                        "ts": 1735000000000,
                        "kind": "image",
                        "attachment": {
                            "id": ID_A,
                            "name": "shot.png",
                            "mime": "image/png",
                            "size": len(PNG),
                            "width": 1,
                            "height": 1,
                            "expired": False,
                        },
                    }
                ]
            }
        ).encode()
        url, stop = start_stub(
            {
                ("POST", "/api/rooms/demo/send-image"): (201, resp, {"Content-Type": "application/json"}),
                ("POST", "/api/rooms/demo/send-images"): (201, resp, {"Content-Type": "application/json"}),
            }
        )
        self.url = url
        self.addCleanup(stop)
        cfg = {"server": url, "key": None, "rooms": {"demo": {"token": "rt_1", "peers": {}}}}
        (self.tmp / "config.json").write_text(json.dumps(cfg), encoding="utf-8")
        self._cfg_patch = unittest.mock.patch.object(
            agmsg_cf, "CONFIG_PATH", self.tmp / "config.json"
        )
        self._cfg_patch.start()
        self.addCleanup(self._cfg_patch.stop)
        self.png = self.tmp / "shot.png"
        self.png.write_bytes(PNG)

    def test_send_image_posts_raw_with_meta(self):
        with unittest.mock.patch.object(
            agmsg_cf, "normalize_image", lambda p: (PNG, "image/png", 1, 1)
        ):
            args = agmsg_cf.build_parser().parse_args(
                ["send", "--room", "demo", "--from", "cc", "--to", "agy",
                 "--image", str(self.png), "hi"]
            )
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                rc = args.func(args)
        self.assertEqual(rc, 0)
        self.assertIn("sent to agy (id 5)", out.getvalue())
        method, path, headers, body = RECEIVED[-1]
        self.assertEqual((method, path), ("POST", "/api/rooms/demo/send-image"))
        self.assertEqual(headers.get("authorization"), "Bearer rt_1")
        self.assertEqual(headers.get("content-type"), "application/octet-stream")
        self.assertEqual(body, PNG)
        meta = decode_meta(headers["x-agmsg-meta"])
        self.assertEqual(meta["from"], "cc")
        self.assertEqual(meta["to"], "agy")  # original string, not split
        self.assertEqual(meta["name"], "shot.png")
        self.assertEqual(meta["caption"], "hi")
        self.assertEqual((meta["width"], meta["height"]), (1, 1))

    def test_send_image_blank_caption(self):
        with unittest.mock.patch.object(
            agmsg_cf, "normalize_image", lambda p: (PNG, "image/png", None, None)
        ):
            args = agmsg_cf.build_parser().parse_args(
                ["send", "--room", "demo", "--from", "cc", "--to", "all",
                 "--image", str(self.png)]
            )
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                rc = args.func(args)
        self.assertEqual(rc, 0)
        meta = decode_meta(RECEIVED[-1][2]["x-agmsg-meta"])
        self.assertEqual(meta["caption"], "")

    def test_send_multiple_images_in_order_first_caption_only(self):
        second = self.tmp / "second.png"
        second.write_bytes(PNG)
        seen = []
        with unittest.mock.patch.object(
            agmsg_cf, "normalize_image", lambda p: seen.append(p.name) or (PNG, "image/png", 1, 1)
        ):
            args = agmsg_cf.build_parser().parse_args(
                ["send", "--room", "demo", "--from", "cc", "--to", "all",
                 "--image", str(self.png), "--image", str(second), "两张"]
            )
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                rc = args.func(args)
        self.assertEqual(rc, 0)
        self.assertEqual(seen, ["shot.png", "second.png"])
        self.assertEqual(len(RECEIVED), 1)
        method, path, headers, body = RECEIVED[0]
        self.assertEqual((method, path), ("POST", "/api/rooms/demo/send-images"))
        self.assertEqual(headers.get("authorization"), "Bearer rt_1")
        payload = json.loads(body)
        self.assertEqual(payload["from"], "cc")
        self.assertEqual(payload["to"], "all")
        self.assertEqual(payload["text"], "两张")
        self.assertEqual([im["name"] for im in payload["images"]], ["shot.png", "second.png"])
        self.assertEqual(base64.b64decode(payload["images"][0]["data"]), PNG)

    def test_send_image_empty_path_rejected(self):
        with unittest.mock.patch.object(agmsg_cf, "normalize_image",
                                        side_effect=AssertionError("must not run")):
            args = agmsg_cf.build_parser().parse_args(
                ["send", "--room", "demo", "--from", "cc", "--to", "all", "--image", ""]
            )
            with self.assertRaises(SystemExit) as cm:
                args.func(args)
        self.assertIn("image not found", str(cm.exception))

    def test_send_image_caption_too_large_before_request(self):
        calls = []
        with unittest.mock.patch.object(agmsg_cf, "normalize_image",
                                        side_effect=lambda p: calls.append(p) or (PNG, "image/png", None, None)):
            args = agmsg_cf.build_parser().parse_args(
                ["send", "--room", "demo", "--from", "cc", "--to", "all",
                 "--image", str(self.png), "x" * (agmsg_cf.MAX_IMAGE_CAPTION_BYTES + 1)]
            )
            with self.assertRaises(SystemExit) as cm:
                args.func(args)
        self.assertIn("caption too large", str(cm.exception))
        self.assertEqual(calls, [])  # rejected before normalize, never mind the request
        self.assertEqual([r for r in RECEIVED if r[1] == "/api/rooms/demo/send-image"], [])


class TestDownloadImage(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        RECEIVED.clear()
        self._old_cache = os.environ.get("AGMSG_CF_CACHE_DIR")
        os.environ["AGMSG_CF_CACHE_DIR"] = str(self.tmp / "cache")
        self.addCleanup(
            lambda: os.environ.__setitem__("AGMSG_CF_CACHE_DIR", self._old_cache)
            if self._old_cache is not None
            else os.environ.pop("AGMSG_CF_CACHE_DIR", None)
        )
        routes = {
            ("GET", f"/api/rooms/demo/attachments/{ID_A}"): (200, PNG, {"Content-Type": "image/png"}),
            ("GET", f"/api/rooms/demo/attachments/{ID_B}"): (410, b'{"error":"attachment expired"}', {"Content-Type": "application/json"}),
            ("GET", f"/api/rooms/demo/attachments/{ID_C}"): (500, b"boom", {"Content-Type": "text/plain"}),
            # unknown Content-Type: extension must fall back to byte sniffing
            ("GET", f"/api/rooms/demo/attachments/{ID_D}"): (200, PNG, {"Content-Type": "application/octet-stream"}),
            ("GET", f"/api/rooms/demo/attachments/{ID_E}"): (404, b'{"error":"attachment not found"}', {"Content-Type": "application/json"}),
        }
        url, stop = start_stub(routes)
        self.url = url
        self.addCleanup(stop)

    def _attachment_gets(self):
        return [r for r in RECEIVED if r[0] == "GET" and "/attachments/" in r[1]]

    def test_download_writes_cached_file(self):
        p = agmsg_cf.download_image(self.url, "demo", "rt", {"id": ID_A})
        self.assertEqual(p, self.tmp / "cache" / "demo" / f"{ID_A}.png")
        self.assertEqual(p.read_bytes(), PNG)
        self.assertEqual(os.stat(p).st_mode & 0o777, 0o600)
        self.assertEqual(os.stat(p.parent).st_mode & 0o777, 0o700)
        # cache root and its agmsg-cf parent are 0700 too
        self.assertEqual(os.stat(self.tmp / "cache").st_mode & 0o777, 0o700)
        self.assertEqual(os.stat(self.tmp / "cache" / "demo").st_mode & 0o777, 0o700)
        # unique hidden .tmp naming leaves no in-flight leftovers behind
        self.assertEqual(sorted(os.listdir(p.parent)), [f"{ID_A}.png"])
        self.assertFalse([n for n in os.listdir(p.parent) if ".tmp" in n])
        self.assertEqual(self._attachment_gets()[-1][2].get("authorization"), "Bearer rt")
        n = len(self._attachment_gets())
        p2 = agmsg_cf.download_image(self.url, "demo", "rt", {"id": ID_A, "mime": "image/png"})
        self.assertEqual(p2, p)
        self.assertEqual(len(self._attachment_gets()), n)  # cache reuse, no HTTP

    def test_download_sniffs_unknown_content_type(self):
        p = agmsg_cf.download_image(self.url, "demo", "rt", {"id": ID_D})
        self.assertEqual(p.name, f"{ID_D}.png")

    def test_expired_vs_transient(self):
        with self.assertRaises(agmsg_cf.AttachmentExpired):
            agmsg_cf.download_image(self.url, "demo", "rt", {"id": ID_B})
        with self.assertRaises(agmsg_cf.AttachmentExpired):
            agmsg_cf.download_image(self.url, "demo", "rt", {"id": ID_E})  # 404 too
        with self.assertRaises(agmsg_cf.AttachmentDownloadError):
            agmsg_cf.download_image(self.url, "demo", "rt", {"id": ID_C})
        # failures leave no file (not even a .tmp) behind
        demo = self.tmp / "cache" / "demo"
        listing = os.listdir(demo) if demo.is_dir() else []
        self.assertNotIn(f"{ID_B}.png", listing)
        self.assertNotIn(f"{ID_C}.png", listing)
        self.assertNotIn(f"{ID_E}.png", listing)
        self.assertFalse(any(n.endswith(".tmp") for n in listing))

    def test_network_error_is_transient(self):
        # connection refused -> URLError (an OSError) -> AttachmentDownloadError
        with self.assertRaises(agmsg_cf.AttachmentDownloadError):
            agmsg_cf.download_image("http://127.0.0.1:1", "demo", "rt", {"id": ID_A})

    def test_bad_id_or_room_rejected(self):
        with self.assertRaises(ValueError):
            agmsg_cf.download_image(self.url, "demo", "rt", {"id": "../x"})
        with self.assertRaises(ValueError):
            agmsg_cf.download_image(self.url, "../x", "rt", {"id": ID_A})
        # 非法 room 不得发出任何请求
        self.assertEqual(self._attachment_gets(), [])


class TestFmtMsg(unittest.TestCase):
    TS = 1735000000000  # fixed epoch ms

    def _msg(self, **kw):
        m = {
            "id": 5,
            "from": "cc",
            "to": "agy",
            "text": "caption here",
            "ts": self.TS,
            "kind": "image",
            "attachment": {
                "id": ID_A,
                "name": "shot.png",
                "mime": "image/png",
                "size": 67,
                "width": 1,
                "height": 1,
                "expired": False,
            },
        }
        m.update(kw)
        return m

    def _ts(self):
        return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(self.TS / 1000))

    def test_image_line_exact(self):
        line = agmsg_cf.fmt_msg(self._msg(_image="/home/x/.cache/agmsg-cf/attachments/demo/a.png"))
        self.assertEqual(
            line,
            f"[{self._ts()}] cc -> agy: [image] "
            f"/home/x/.cache/agmsg-cf/attachments/demo/a.png "
            f"(id={ID_A}, name=shot.png, caption=caption here)",
        )

    def test_image_labels(self):
        self.assertIn("[image] [图片已过期] (id=", agmsg_cf.fmt_msg(self._msg(_image="[图片已过期]")))
        self.assertIn("[image] 下载失败 (id=", agmsg_cf.fmt_msg(self._msg(_image="下载失败")))
        # no _image set: derive from attachment.expired
        self.assertIn("[image] - (id=", agmsg_cf.fmt_msg(self._msg()))
        self.assertIn(
            "[image] [图片已过期] (id=",
            agmsg_cf.fmt_msg(self._msg(attachment={**self._msg()["attachment"], "expired": True})),
        )

    def test_text_line_unchanged(self):
        m = {"id": 1, "from": "a", "to": "all", "text": "hello", "ts": self.TS, "kind": "text"}
        self.assertEqual(agmsg_cf.fmt_msg(m), f"[{self._ts()}] a -> all: hello")
        # local messages carry no kind field at all
        m2 = {"id": 1, "from": "a", "to": "all", "text": "hello", "ts": self.TS}
        self.assertEqual(agmsg_cf.fmt_msg(m2), f"[{self._ts()}] a -> all: hello")


class TestHistoryDecoration(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        RECEIVED.clear()
        self._old_cache = os.environ.get("AGMSG_CF_CACHE_DIR")
        os.environ["AGMSG_CF_CACHE_DIR"] = str(self.tmp / "cache")
        self.addCleanup(
            lambda: os.environ.__setitem__("AGMSG_CF_CACHE_DIR", self._old_cache)
            if self._old_cache is not None
            else os.environ.pop("AGMSG_CF_CACHE_DIR", None)
        )

    def test_history_uses_cache_without_download(self):
        att = lambda i, expired=False: {  # noqa: E731
            "id": i, "name": "x.png", "mime": "image/png", "size": 1,
            "width": None, "height": None, "expired": expired,
        }
        msgs = [
            {"id": 1, "from": "cc", "to": "agy", "text": "c1", "ts": 1, "kind": "image", "attachment": att(ID_A)},
            {"id": 2, "from": "cc", "to": "agy", "text": "c2", "ts": 2, "kind": "image", "attachment": att(ID_B)},
            {"id": 3, "from": "cc", "to": "agy", "text": "c3", "ts": 3, "kind": "image", "attachment": att(ID_C, expired=True)},
            {"id": 4, "from": "cc", "to": "agy", "text": "plain", "ts": 4, "kind": "text"},
        ]
        resp = json.dumps({"messages": msgs}).encode()
        url, stop = start_stub({("GET", "/api/rooms/demo/history"): (200, resp, {"Content-Type": "application/json"})})
        self.addCleanup(stop)
        cfg = {"server": url, "key": None, "rooms": {"demo": {"token": "rt", "peers": {}}}}
        (self.tmp / "config.json").write_text(json.dumps(cfg), encoding="utf-8")
        with unittest.mock.patch.object(agmsg_cf, "CONFIG_PATH", self.tmp / "config.json"):
            # pre-seed cache only for ID_A
            cached = agmsg_cf.attachment_cache_path("demo", ID_A, "image/png")
            cached.parent.mkdir(parents=True, exist_ok=True)
            cached.write_bytes(PNG)
            args = agmsg_cf.build_parser().parse_args(
                ["history", "--room", "demo", "--me", "agy"]
            )
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                rc = args.func(args)
        self.assertEqual(rc, 0)
        lines = out.getvalue().splitlines()
        self.assertEqual(len(lines), 4)
        self.assertIn(f"[image] {cached} (id={ID_A},", lines[0])
        self.assertIn("[image] - (id=", lines[1])
        self.assertIn("[image] [图片已过期] (id=", lines[2])
        self.assertTrue(lines[3].endswith(": plain"))
        self.assertEqual([r for r in RECEIVED if "/attachments/" in r[1]], [])


class TestWaitImageBatch(unittest.TestCase):
    """cmd_wait CF branch with a mixed batch: path / expired-skip / 410 / 500 / text."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        RECEIVED.clear()
        self._old_cache = os.environ.get("AGMSG_CF_CACHE_DIR")
        os.environ["AGMSG_CF_CACHE_DIR"] = str(self.tmp / "cache")
        self.addCleanup(
            lambda: os.environ.__setitem__("AGMSG_CF_CACHE_DIR", self._old_cache)
            if self._old_cache is not None
            else os.environ.pop("AGMSG_CF_CACHE_DIR", None)
        )
        routes = {
            ("GET", f"/api/rooms/demo/attachments/{ID_A}"): (200, PNG, {"Content-Type": "image/png"}),
            ("GET", f"/api/rooms/demo/attachments/{ID_C}"): (410, b'{"error":"attachment expired"}', {"Content-Type": "application/json"}),
            ("GET", f"/api/rooms/demo/attachments/{ID_D}"): (500, b"boom", {"Content-Type": "text/plain"}),
        }
        url, stop = start_stub(routes)
        self.url = url
        self.addCleanup(stop)
        cfg = {"server": url, "key": None, "rooms": {"demo": {"token": "rt", "peers": {}}}}
        (self.tmp / "config.json").write_text(json.dumps(cfg), encoding="utf-8")

    def _att(self, i, expired=False):
        return {"id": i, "name": "x.png", "mime": "image/png", "size": 1,
                "width": None, "height": None, "expired": expired}

    def test_mixed_batch_labels_and_cursor(self):
        msgs = [
            {"id": 1, "from": "cc", "to": "agy", "text": "c1", "ts": 1, "kind": "image", "attachment": self._att(ID_A)},
            {"id": 2, "from": "cc", "to": "agy", "text": "c2", "ts": 2, "kind": "image", "attachment": self._att(ID_B, expired=True)},
            {"id": 3, "from": "cc", "to": "agy", "text": "c3", "ts": 3, "kind": "image", "attachment": self._att(ID_C)},
            {"id": 4, "from": "cc", "to": "agy", "text": "c4", "ts": 4, "kind": "image", "attachment": self._att(ID_D)},
            {"id": 5, "from": "cc", "to": "agy", "text": "after", "ts": 5, "kind": "text"},
        ]

        async def fake_wait(server, room, token, name, cursor, instance, timeout):
            return msgs, {"maxId": 5}

        with unittest.mock.patch.object(agmsg_cf, "_wait", fake_wait), \
             unittest.mock.patch.object(agmsg_cf, "CONFIG_PATH", self.tmp / "config.json"):
            args = agmsg_cf.build_parser().parse_args(
                ["wait", "--room", "demo", "--me", "agy", "--timeout", "2"]
            )
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                rc = args.func(args)
        self.assertEqual(rc, 0, out.getvalue())
        lines = out.getvalue().splitlines()
        self.assertEqual(len(lines), 5)
        cached = self.tmp / "cache" / "demo" / f"{ID_A}.png"
        self.assertIn(f"[image] {cached} (id={ID_A},", lines[0])
        self.assertTrue(cached.exists())
        self.assertIn("[image] [图片已过期] (id=", lines[1])
        self.assertIn("[image] [图片已过期] (id=", lines[2])  # 410 -> expired label
        self.assertIn(f"[image] 下载失败 (id={ID_D},", lines[3])  # 500 -> transient, id kept
        self.assertIn(": after", lines[4])  # failure does not abort later messages

        # expired-flag message short-circuits without any HTTP GET
        self.assertEqual([r for r in RECEIVED if ID_B in r[1]], [])
        # cursor persisted through config_session
        saved = json.loads((self.tmp / "config.json").read_text(encoding="utf-8"))
        self.assertEqual(saved["rooms"]["demo"]["peers"]["agy"]["cursor"], 5)

    def test_output_failure_does_not_advance_cursor(self):
        # Cursor must only be persisted after the messages were written out; if
        # printing dies mid-way, the batch is replayed next time (at-least-once).
        # 打印中途失败时不能推进游标，下次 wait 要能重放这批消息。
        msgs = [{"id": 9, "from": "cc", "to": "agy", "text": "unseen", "ts": 1, "kind": "text"}]

        async def fake_wait(server, room, token, name, cursor, instance, timeout):
            return msgs, {"maxId": 9}

        class BrokenOut:
            def write(self, _s):
                raise BrokenPipeError("stdout closed")

            def flush(self):
                raise BrokenPipeError("stdout closed")

        with unittest.mock.patch.object(agmsg_cf, "_wait", fake_wait), \
             unittest.mock.patch.object(agmsg_cf, "CONFIG_PATH", self.tmp / "config.json"), \
             contextlib.redirect_stdout(BrokenOut()):
            args = agmsg_cf.build_parser().parse_args(
                ["wait", "--room", "demo", "--me", "agy", "--timeout", "2"]
            )
            with self.assertRaises(BrokenPipeError):
                args.func(args)
        saved = json.loads((self.tmp / "config.json").read_text(encoding="utf-8"))
        self.assertNotIn("agy", saved["rooms"]["demo"]["peers"])


class TestCacheDirPermissions(unittest.TestCase):
    """Parent-dir chmod must only happen for the self-created agmsg-cf layer."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        RECEIVED.clear()
        url, stop = start_stub({
            ("GET", f"/api/rooms/demo/attachments/{ID_A}"): (200, PNG, {"Content-Type": "image/png"}),
        })
        self.url = url
        self.addCleanup(stop)

    @contextlib.contextmanager
    def _env(self, **mapping):
        saved = {}
        for k, v in mapping.items():
            saved[k] = os.environ.get(k)
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        try:
            yield
        finally:
            for k, v in saved.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

    def _download(self):
        return agmsg_cf.download_image(self.url, "demo", "rt", {"id": ID_A})

    def test_explicit_env_leaves_parent_mode(self):
        pkg = self.tmp / "pkg"
        pkg.mkdir()
        os.chmod(pkg, 0o755)
        root = pkg / "cache"
        with self._env(AGMSG_CF_CACHE_DIR=str(root)):
            p = self._download()
        self.assertEqual(os.stat(pkg).st_mode & 0o777, 0o755)  # parent untouched
        self.assertEqual(os.stat(root).st_mode & 0o777, 0o700)
        self.assertEqual(os.stat(p.parent).st_mode & 0o777, 0o700)

    def test_xdg_mode_tightens_only_our_layers(self):
        xdg = self.tmp / "xdg"
        xdg.mkdir()
        os.chmod(xdg, 0o755)
        with self._env(AGMSG_CF_CACHE_DIR=None, XDG_CACHE_HOME=str(xdg)):
            p = self._download()
        self.assertEqual(os.stat(xdg).st_mode & 0o777, 0o755)  # XDG base untouched
        self.assertEqual(os.stat(xdg / "agmsg-cf").st_mode & 0o777, 0o700)
        self.assertEqual(os.stat(xdg / "agmsg-cf" / "attachments").st_mode & 0o777, 0o700)
        self.assertEqual(os.stat(p.parent).st_mode & 0o777, 0o700)


class TestCliSubprocess(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.png = self.tmp / "shot.png"
        self.png.write_bytes(PNG)

    def test_send_image_empty_string_rejected(self):
        # --image "" is still an image request (not-None guard), and the empty
        # path must not silently fall through to text-send
        r = cli(self.tmp, "send", "--room", "local/demo", "--from", "cc",
                "--to", "all", "--image", "")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("本地房间不支持图片", r.stderr)  # local guard fires first

    def test_send_image_local_rejected(self):
        r = cli(self.tmp, "send", "--room", "local/demo", "--from", "cc",
                "--to", "all", "--image", str(self.png), "hi")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("本地房间不支持图片", r.stderr)

    def test_get_image_local_rejected(self):
        r = cli(self.tmp, "get-image", "--room", "local/demo", ID_A)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("本地房间不支持图片", r.stderr)

    def test_get_image_bad_id(self):
        r = cli(self.tmp, "get-image", "--room", "demo", "../x")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("invalid attachment id", r.stderr)

    def test_get_image_bad_room_name(self):
        r = cli(self.tmp, "get-image", "--room", "Bad Name", ID_A)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("invalid room name", r.stderr)

    def test_get_image_expired_nonzero(self):
        RECEIVED.clear()
        url, stop = start_stub({
            ("GET", f"/api/rooms/demo/attachments/{ID_B}"): (410, b'{"error":"attachment expired"}', {"Content-Type": "application/json"}),
        })
        self.addCleanup(stop)
        cfg = {"server": url, "key": None, "rooms": {"demo": {"token": "rt", "peers": {}}}}
        (self.tmp / "config.json").write_text(json.dumps(cfg), encoding="utf-8")
        r = cli(self.tmp, "get-image", "--room", "demo", ID_B, server=url)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("expired", r.stderr)

    def test_send_image_success_via_stub(self):
        RECEIVED.clear()
        resp = json.dumps(
            {"messages": [{"id": 9, "from": "cc", "to": "all", "text": "", "ts": 1,
                           "kind": "image", "attachment": {
                               "id": ID_A, "name": "shot.png", "mime": "image/png",
                               "size": len(PNG), "width": None, "height": None, "expired": False}}]}
        ).encode()
        url, stop = start_stub({
            ("POST", "/api/rooms/demo/send-image"): (201, resp, {"Content-Type": "application/json"}),
        })
        self.addCleanup(stop)
        cfg = {"server": url, "key": None, "rooms": {"demo": {"token": "rt", "peers": {}}}}
        (self.tmp / "config.json").write_text(json.dumps(cfg), encoding="utf-8")
        # stdin is an open PIPE that never receives data: with --image the CLI
        # must not read it, so the run has to finish inside the timeout
        r = subprocess.run(
            ["uv", "run", "--quiet", "skill/scripts/agmsg_cf.py", "send",
             "--room", "demo", "--from", "cc", "--to", "all", "--image", str(self.png)],
            cwd=ROOT,
            env=base_env(self.tmp, url),
            stdin=subprocess.PIPE,
            capture_output=True,
            text=True,
            timeout=90,
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("sent to all (id 9)", r.stdout)


class TestMainWiring(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self._old_cache = os.environ.get("AGMSG_CF_CACHE_DIR")
        os.environ["AGMSG_CF_CACHE_DIR"] = str(self.tmp / "cache")
        self.addCleanup(
            lambda: os.environ.__setitem__("AGMSG_CF_CACHE_DIR", self._old_cache)
            if self._old_cache is not None
            else os.environ.pop("AGMSG_CF_CACHE_DIR", None)
        )

    def test_main_cleans_cache_once(self):
        calls = []
        with unittest.mock.patch.object(agmsg_cf, "cleanup_cache", lambda: calls.append(1)), \
             unittest.mock.patch.object(sys, "argv", ["agmsg-cf", "who", "--room", "local/demo"]), \
             unittest.mock.patch.object(agmsg_cf, "CONFIG_PATH", self.tmp / "config.json"):
            with self.assertRaises(SystemExit):  # no local entry -> exits
                agmsg_cf.main()
        self.assertEqual(len(calls), 1)

    def test_main_reports_expired(self):
        cfg_path = self.tmp / "config.json"
        cfg_path.write_text(
            json.dumps({"server": "http://127.0.0.1:1", "key": None,
                        "rooms": {"demo": {"token": "rt", "peers": {}}}}),
            encoding="utf-8",
        )
        err = io.StringIO()
        with unittest.mock.patch.object(agmsg_cf, "CONFIG_PATH", cfg_path), \
             unittest.mock.patch.object(sys, "argv", ["agmsg-cf", "get-image", "--room", "demo", ID_A]), \
             unittest.mock.patch.object(agmsg_cf, "download_image",
                                        side_effect=agmsg_cf.AttachmentExpired("attachment expired")):
            with contextlib.redirect_stderr(err):
                rc = agmsg_cf.main()
        self.assertNotEqual(rc, 0)
        self.assertIn("error:", err.getvalue())
        self.assertIn("expired", err.getvalue())

        err2 = io.StringIO()
        with unittest.mock.patch.object(agmsg_cf, "CONFIG_PATH", cfg_path), \
             unittest.mock.patch.object(sys, "argv", ["agmsg-cf", "get-image", "--room", "demo", ID_A]), \
             unittest.mock.patch.object(agmsg_cf, "download_image",
                                        side_effect=agmsg_cf.AttachmentDownloadError("boom")):
            with contextlib.redirect_stderr(err2):
                rc = agmsg_cf.main()
        self.assertNotEqual(rc, 0)
        self.assertIn("boom", err2.getvalue())



class TestMultiAttachmentsDisplay(unittest.TestCase):
    def test_fmt_msg_multi_and_history_markers(self):
        m = {
            "id": 9, "from": "alice", "to": "all", "ts": 1735000000000,
            "kind": "image", "text": "两张",
            "attachments": [
                {"id": ID_A, "name": "a.png", "expired": False},
                {"id": ID_B, "name": "b.png", "expired": True},
            ],
            "attachment": {"id": ID_A, "name": "a.png", "expired": False},
        }
        agmsg_cf._decorate_history_image("demo", m)
        out = agmsg_cf.fmt_msg(m)
        self.assertIn("ids=" + ID_A + "," + ID_B, out)
        self.assertIn("names=a.png,b.png", out)
        self.assertIn("caption=两张", out)
        self.assertIn("-, [图片已过期]", out)


if __name__ == "__main__":
    unittest.main()
