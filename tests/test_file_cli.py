"""Tests for the CLI generic-file pipeline: cache paths, send --file,
download, fmt_msg/wait/history wiring, get-file.

CLI 通用文件链路单测：python3 tests/test_file_cli.py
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
import unittest
import unittest.mock
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "skill" / "scripts"))

import agmsg_cf  # noqa: E402

# A minimal "PDF-ish" blob (bytes do not matter to the file pipeline; only the
# declared/served mime does). 内容字节本身不参与校验，mime 才是关键。
PDF_BYTES = b"%PDF-1.4\n" + b"\x00" * 64
ZIP_BYTES = b"PK\x03\x04" + b"\x00" * 64
HTML_BYTES = b"<html><body>hi</body></html>"

ID_A = "0123456789abcdef0123456789abcdef"
ID_B = "abcdef0123456789abcdef0123456789"
ID_C = "11111111111111111111111111111111"
ID_D = "22222222222222222222222222222222"
ID_E = "33333333333333333333333333333333"

# every stub request lands here: (method, full_path, headers, body)
RECEIVED: list = []


class _StubHandler(BaseHTTPRequestHandler):
    routes: dict = {}  # (method, path_without_query) -> (status, body, headers)

    def _run(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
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
    _StubHandler.routes = routes
    srv = ThreadingHTTPServer(("127.0.0.1", 0), _StubHandler)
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


def file_msg(att_id: str, *, name: str = "报告.pdf", size: int = len(PDF_BYTES),
             caption: str = "看这个", kind: str = "file", expired: bool = False) -> dict:
    return {
        "id": 9,
        "from": "cc",
        "to": "agy",
        "text": caption,
        "ts": 1735000000000,
        "kind": kind,
        "attachment": {
            "id": att_id,
            "name": name,
            "mime": "application/pdf",
            "size": size,
            "width": None,
            "height": None,
            "expired": expired,
        },
    }


class TestAttachmentExt(unittest.TestCase):
    def test_known_and_fallback_extensions(self):
        cases = {
            "application/pdf": "pdf",
            "application/zip": "zip",
            "text/plain": "txt",
            "text/markdown": "md",
            "application/octet-stream": "bin",
            "application/x-weird-bin-format": "bin",
            "": "bin",
        }
        for mime, ext in cases.items():
            self.assertEqual(agmsg_cf.attachment_ext(mime), ext, mime)

    def test_image_mimes_keep_legacy_names(self):
        self.assertEqual(agmsg_cf.attachment_ext("image/jpeg"), "jpg")
        self.assertEqual(agmsg_cf.attachment_ext("image/png"), "png")

    def test_generic_cache_path_guards(self):
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root, ignore_errors=True)
        os.environ["AGMSG_CF_CACHE_DIR"] = str(root / "cache")
        p = agmsg_cf.generic_cache_path("demo", ID_A, "application/pdf")
        self.assertEqual(p, root / "cache" / "demo" / f"{ID_A}.pdf")
        with self.assertRaises(ValueError):
            agmsg_cf.generic_cache_path("../x", ID_A, "application/pdf")
        with self.assertRaises(ValueError):
            agmsg_cf.generic_cache_path("demo", "../x", "application/pdf")
        with self.assertRaises(ValueError):
            agmsg_cf.generic_cache_path("demo", "DEADBEEF" * 4, "application/pdf")


class TestSendFile(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        RECEIVED.clear()
        resp = json.dumps({"messages": [file_msg(ID_A)]}).encode()
        url, stop = start_stub({
            ("POST", "/api/rooms/demo/send-file"): (201, resp, {"Content-Type": "application/json"}),
        })
        self.url = url
        self.addCleanup(stop)
        cfg = {"server": url, "key": None, "rooms": {"demo": {"token": "rt_1", "peers": {}}}}
        (self.tmp / "config.json").write_text(json.dumps(cfg), encoding="utf-8")
        self._cfg_patch = unittest.mock.patch.object(agmsg_cf, "CONFIG_PATH", self.tmp / "config.json")
        self._cfg_patch.start()
        self.addCleanup(self._cfg_patch.stop)
        self.pdf = self.tmp / "报告.pdf"
        self.pdf.write_bytes(PDF_BYTES)

    def test_send_file_posts_raw_with_meta(self):
        args = agmsg_cf.build_parser().parse_args(
            ["send", "--room", "demo", "--from", "cc", "--to", "agy",
             "--file", str(self.pdf), "看这个"]
        )
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rc = args.func(args)
        self.assertEqual(rc, 0)
        self.assertIn(f"sent 报告.pdf to agy (id 9)", out.getvalue())
        method, path, headers, body = RECEIVED[-1]
        self.assertEqual((method, path), ("POST", "/api/rooms/demo/send-file"))
        self.assertEqual(headers.get("authorization"), "Bearer rt_1")
        self.assertEqual(headers.get("content-type"), "application/octet-stream")
        self.assertEqual(body, PDF_BYTES)
        meta = decode_meta(headers["x-agmsg-meta"])
        self.assertEqual(meta["from"], "cc")
        self.assertEqual(meta["to"], "agy")  # original string, not split
        self.assertEqual(meta["name"], "报告.pdf")
        self.assertEqual(meta["caption"], "看这个")
        self.assertEqual(meta["mime"], "application/pdf")  # guessed from extension
        self.assertNotIn("width", meta)  # files carry no dimensions
        self.assertNotIn("height", meta)

    def test_send_file_blank_caption_and_unknown_ext_octet_stream(self):
        p = self.tmp / "noext"
        p.write_bytes(PDF_BYTES)
        args = agmsg_cf.build_parser().parse_args(
            ["send", "--room", "demo", "--from", "cc", "--to", "all", "--file", str(p)]
        )
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rc = args.func(args)
        self.assertEqual(rc, 0)
        meta = decode_meta(RECEIVED[-1][2]["x-agmsg-meta"])
        self.assertEqual(meta["caption"], "")
        self.assertEqual(meta["mime"], "application/octet-stream")

    def test_send_multiple_files_separate_messages_in_order(self):
        second = self.tmp / "data.zip"
        second.write_bytes(ZIP_BYTES)
        args = agmsg_cf.build_parser().parse_args(
            ["send", "--room", "demo", "--from", "cc", "--to", "all",
             "--file", str(self.pdf), "--file", str(second), "两个"]
        )
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rc = args.func(args)
        self.assertEqual(rc, 0)
        posts = [r for r in RECEIVED if r[1] == "/api/rooms/demo/send-file"]
        self.assertEqual(len(posts), 2)  # one message per file, not a batch
        self.assertEqual(posts[0][3], PDF_BYTES)
        self.assertEqual(posts[1][3], ZIP_BYTES)
        self.assertEqual(decode_meta(posts[0][2]["x-agmsg-meta"])["name"], "报告.pdf")
        self.assertEqual(decode_meta(posts[1][2]["x-agmsg-meta"])["name"], "data.zip")
        self.assertEqual(decode_meta(posts[1][2]["x-agmsg-meta"])["mime"], "application/zip")
        self.assertIn("报告.pdf", out.getvalue())
        self.assertIn("data.zip", out.getvalue())

    def test_send_file_all_validated_before_any_request(self):
        big = self.tmp / "big.bin"
        big.write_bytes(b"x" * (agmsg_cf.MAX_FILE_BYTES + 1))
        args = agmsg_cf.build_parser().parse_args(
            ["send", "--room", "demo", "--from", "cc", "--to", "all",
             "--file", str(self.pdf), "--file", str(big)]
        )
        with self.assertRaises(SystemExit) as cm:
            args.func(args)
        self.assertIn("file too large", str(cm.exception))
        self.assertEqual([r for r in RECEIVED if r[1] == "/api/rooms/demo/send-file"], [])

    def test_send_file_empty_and_missing_rejected(self):
        empty = self.tmp / "empty.bin"
        empty.write_bytes(b"")
        args = agmsg_cf.build_parser().parse_args(
            ["send", "--room", "demo", "--from", "cc", "--to", "all", "--file", str(empty)]
        )
        with self.assertRaises(SystemExit) as cm:
            args.func(args)
        self.assertIn("empty file", str(cm.exception))

        args = agmsg_cf.build_parser().parse_args(
            ["send", "--room", "demo", "--from", "cc", "--to", "all", "--file", ""]
        )
        with self.assertRaises(SystemExit) as cm:
            args.func(args)
        self.assertIn("file not found", str(cm.exception))

    def test_send_image_and_file_conflict_rejected(self):
        args = agmsg_cf.build_parser().parse_args(
            ["send", "--room", "demo", "--from", "cc", "--to", "all",
             "--image", "x.png", "--file", str(self.pdf)]
        )
        with self.assertRaises(SystemExit) as cm:
            args.func(args)
        self.assertIn("cannot be combined", str(cm.exception))
        self.assertEqual(RECEIVED, [])

    def test_send_file_caption_too_large_before_request(self):
        args = agmsg_cf.build_parser().parse_args(
            ["send", "--room", "demo", "--from", "cc", "--to", "all",
             "--file", str(self.pdf), "x" * (agmsg_cf.MAX_IMAGE_CAPTION_BYTES + 1)]
        )
        with self.assertRaises(SystemExit) as cm:
            args.func(args)
        self.assertIn("caption too large", str(cm.exception))
        self.assertEqual([r for r in RECEIVED if r[1] == "/api/rooms/demo/send-file"], [])


class TestDownloadGeneric(unittest.TestCase):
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
            ("GET", f"/api/rooms/demo/attachments/{ID_A}"): (200, PDF_BYTES, {"Content-Type": "application/pdf"}),
            ("GET", f"/api/rooms/demo/attachments/{ID_B}"): (200, HTML_BYTES, {"Content-Type": "text/html; charset=utf-8"}),
            ("GET", f"/api/rooms/demo/attachments/{ID_C}"): (200, ZIP_BYTES, {"Content-Type": "application/x-funny-format"}),
            ("GET", f"/api/rooms/demo/attachments/{ID_D}"): (200, b"", {"Content-Type": "application/pdf"}),
            ("GET", f"/api/rooms/demo/attachments/{ID_E}"): (410, b'{"error":"attachment expired"}', {"Content-Type": "application/json"}),
        }
        url, stop = start_stub(routes)
        self.url = url
        self.addCleanup(stop)

    def test_pdf_lands_with_pdf_extension(self):
        p = agmsg_cf.download_image(self.url, "demo", "rt", {"id": ID_A})
        self.assertEqual(p, self.tmp / "cache" / "demo" / f"{ID_A}.pdf")
        self.assertEqual(p.read_bytes(), PDF_BYTES)
        self.assertEqual(os.stat(p).st_mode & 0o777, 0o600)

    def test_html_content_type_becomes_extension(self):
        p = agmsg_cf.download_image(self.url, "demo", "rt", {"id": ID_B})
        self.assertEqual(p.name, f"{ID_B}.html")
        self.assertEqual(p.read_bytes(), HTML_BYTES)

    def test_unknown_content_type_falls_back_to_bin(self):
        p = agmsg_cf.download_image(self.url, "demo", "rt", {"id": ID_C})
        self.assertEqual(p.name, f"{ID_C}.bin")

    def test_empty_body_is_transient_failure(self):
        with self.assertRaises(agmsg_cf.AttachmentDownloadError):
            agmsg_cf.download_image(self.url, "demo", "rt", {"id": ID_D})
        demo = self.tmp / "cache" / "demo"
        listing = os.listdir(demo) if demo.is_dir() else []
        self.assertFalse(any(n.startswith(ID_D) for n in listing))

    def test_expired_still_raises(self):
        with self.assertRaises(agmsg_cf.AttachmentExpired):
            agmsg_cf.download_image(self.url, "demo", "rt", {"id": ID_E})

    def test_bad_id_or_room_rejected_without_request(self):
        with self.assertRaises(ValueError):
            agmsg_cf.download_image(self.url, "demo", "rt", {"id": "../x"})
        with self.assertRaises(ValueError):
            agmsg_cf.download_image(self.url, "../x", "rt", {"id": ID_A})
        gets = [r for r in RECEIVED if r[0] == "GET"]
        self.assertEqual(gets, [])


class TestFmtMsgFile(unittest.TestCase):
    def test_file_line_exact(self):
        m = file_msg(ID_A, name="报告.pdf", size=1234, caption="看这个")
        line = agmsg_cf.fmt_msg(m)
        self.assertIn(": [file] - (id=", line)
        self.assertIn("name=报告.pdf", line)
        self.assertIn("size=1234", line)
        self.assertIn("caption=看这个", line)
        self.assertIn(f"[2024-12-24", line)

    def test_file_expired_label(self):
        m = file_msg(ID_A, expired=True)
        self.assertIn("[文件已过期]", agmsg_cf.fmt_msg(m))

    def test_wait_labels_injected_by_decorator(self):
        m = file_msg(ID_A)
        m["_images"] = ["/tmp/cached.pdf"]
        self.assertIn("[file] /tmp/cached.pdf", agmsg_cf.fmt_msg(m))

    def test_text_line_unchanged(self):
        m = {"from": "cc", "to": "all", "text": "hi", "ts": 1735000000000, "kind": "text"}
        self.assertNotIn("[file]", agmsg_cf.fmt_msg(m))


class TestHistoryDecorationFile(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        RECEIVED.clear()
        url, stop = start_stub({})
        self.url = url
        self.addCleanup(stop)
        self._old_cache = os.environ.get("AGMSG_CF_CACHE_DIR")
        os.environ["AGMSG_CF_CACHE_DIR"] = str(self.tmp / "cache")
        self.addCleanup(
            lambda: os.environ.__setitem__("AGMSG_CF_CACHE_DIR", self._old_cache)
            if self._old_cache is not None
            else os.environ.pop("AGMSG_CF_CACHE_DIR", None)
        )
        room_dir = self.tmp / "cache" / "demo"
        room_dir.mkdir(parents=True)
        (room_dir / f"{ID_A}.pdf").write_bytes(PDF_BYTES)

    def test_history_reports_cached_path_without_downloading(self):
        m = file_msg(ID_A)
        agmsg_cf._decorate_history_image("demo", m)
        self.assertEqual(m["_image"], str(self.tmp / "cache" / "demo" / f"{ID_A}.pdf"))
        self.assertEqual([r for r in RECEIVED if r[0] == "GET"], [])  # never downloads

    def test_history_uncached_and_expired(self):
        m = file_msg(ID_B)
        agmsg_cf._decorate_history_image("demo", m)
        self.assertEqual(m["_image"], "-")
        m = file_msg(ID_C, expired=True)
        agmsg_cf._decorate_history_image("demo", m)
        self.assertEqual(m["_image"], "[文件已过期]")

    def test_text_messages_untouched(self):
        m = {"from": "cc", "to": "all", "text": "hi", "ts": 0, "kind": "text"}
        agmsg_cf._decorate_history_image("demo", m)
        self.assertNotIn("_images", m)


class TestWaitFile(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        RECEIVED.clear()
        routes = {
            ("GET", f"/api/rooms/demo/attachments/{ID_A}"): (200, PDF_BYTES, {"Content-Type": "application/pdf"}),
            ("GET", f"/api/rooms/demo/attachments/{ID_B}"): (410, b"{}", {"Content-Type": "application/json"}),
        }
        url, stop = start_stub(routes)
        self.url = url
        self.addCleanup(stop)
        self._old_cache = os.environ.get("AGMSG_CF_CACHE_DIR")
        os.environ["AGMSG_CF_CACHE_DIR"] = str(self.tmp / "cache")
        self.addCleanup(
            lambda: os.environ.__setitem__("AGMSG_CF_CACHE_DIR", self._old_cache)
            if self._old_cache is not None
            else os.environ.pop("AGMSG_CF_CACHE_DIR", None)
        )

    def test_wait_downloads_file_and_labels_expired(self):
        ok = file_msg(ID_A)
        gone = file_msg(ID_B, expired=False, caption="过期文件")
        for m in (ok, gone):
            agmsg_cf._decorate_wait_image(self.url, "demo", "rt", m)
        self.assertEqual(ok["_image"], str(self.tmp / "cache" / "demo" / f"{ID_A}.pdf"))
        self.assertEqual(gone["_image"], "[文件已过期]")
        self.assertEqual(agmsg_cf.fmt_msg(ok).count("[file]"), 1)
        self.assertIn("[文件已过期]", agmsg_cf.fmt_msg(gone))


class TestCliSubprocessFile(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        cfg = {"server": "http://127.0.0.1:1", "key": None,
               "rooms": {"demo": {"token": "rt_1", "peers": {}},
                         "local/loc": {"peers": {}}}}
        (self.tmp / "config.json").write_text(json.dumps(cfg), encoding="utf-8")

    def test_send_file_empty_string_rejected(self):
        r = cli(self.tmp, "send", "--room", "demo", "--from", "cc", "--to", "all", "--file", "")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("file not found", r.stderr)

    def test_send_file_local_rejected(self):
        r = cli(self.tmp, "send", "--room", "local/loc", "--from", "cc", "--to", "all", "--file", "x")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("本地房间不支持文件发送", r.stderr)

    def test_get_file_local_rejected(self):
        r = cli(self.tmp, "get-file", "--room", "local/loc", ID_A)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("本地房间不支持文件", r.stderr)

    def test_get_file_invalid_id_rejected(self):
        r = cli(self.tmp, "get-file", "--room", "demo", "zzz")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("invalid attachment id", r.stderr)

    def test_image_file_conflict_rejected(self):
        r = cli(self.tmp, "send", "--room", "demo", "--from", "cc", "--to", "all",
                "--image", "a.png", "--file", "b.pdf")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("cannot be combined", r.stderr)

    def test_help_lists_get_file(self):
        r = cli(self.tmp, "--help")
        self.assertEqual(r.returncode, 0)
        self.assertIn("get-file", r.stdout)


if __name__ == "__main__":
    unittest.main(verbosity=2)
