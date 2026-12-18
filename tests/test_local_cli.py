"""Tests for the CLI local-room commands (--local flag, local/<name> keys).

本地命令接线测试：python3 tests/test_local_cli.py
"""

import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "skill" / "scripts"))

from agmsg_cf import MAX_MESSAGE_BYTES, LocalStore  # noqa: E402


def base_env(tmp: Path) -> dict:
    """Pin both files into the tmp dir; tests never touch the real config/db.

    钉死两个文件名（下游测试直接读 tmp/"config.json"，两处必须咬合）。
    """
    env = os.environ.copy()
    env.pop("AGMSG_CF_MASTER_KEY", None)  # keep CF branches away from any ambient key
    # unreachable server: any CF api call that slips through fails fast, offline
    env["AGMSG_CF_SERVER"] = "http://127.0.0.1:1"
    env["AGMSG_CF_CONFIG"] = str(tmp / "config.json")
    env["AGMSG_CF_LOCAL_DB"] = str(tmp / "chat.db")
    return env


def run(tmp: Path, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["uv", "run", "--quiet", "skill/scripts/agmsg_cf.py", *args],
        cwd=ROOT,
        env=base_env(tmp),
        capture_output=True,
        text=True,
    )


class TestLocalCli(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)

    def test_create_invite_and_join(self):
        tmp = self.tmp
        r = run(tmp, "create", "--local", "--name", "demo", "--purpose", "p1", "--contact", "cc-dev")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("加入本机房间 demo", r.stdout)
        self.assertIn("join --room demo --local", r.stdout)
        self.assertNotIn("token:", r.stdout)  # 无 token 段
        r2 = run(tmp, "join", "--room", "demo", "--local", "--name", "cc-dev")
        self.assertEqual(r2.returncode, 0, r2.stderr)
        self.assertIn("joined 'demo' as 'cc-dev'", r2.stdout)
        r3 = run(tmp, "who", "--room", "local/demo")
        self.assertEqual(r3.returncode, 0, r3.stderr)
        self.assertIn("cc-dev", r3.stdout)
        self.assertNotIn("owner", r3.stdout)

    def test_send_history(self):
        tmp = self.tmp
        run(tmp, "create", "--local", "--name", "demo")
        run(tmp, "join", "--room", "demo", "--local", "--name", "cc-dev")
        r = run(tmp, "send", "--room", "local/demo", "--from", "cc-dev", "--to", "all", "hello")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("sent to all (id 1)", r.stdout)
        h = run(tmp, "history", "--room", "local/demo", "--me", "agy")
        self.assertIn("hello", h.stdout)  # target=all 人人可见
        h2 = run(tmp, "history", "--room", "local/demo", "--me", "cc-dev")
        self.assertIn("hello", h2.stdout)  # history 含自己发的（target=all）

    def test_create_dup(self):
        tmp = self.tmp
        run(tmp, "create", "--local", "--name", "demo")
        r = run(tmp, "create", "--local", "--name", "demo")
        self.assertEqual(r.returncode, 1)
        self.assertIn("room already exists", r.stderr)

    def test_join_hints(self):
        tmp = self.tmp
        # a typo on a fresh machine must not create the db file
        # 新机器上拼错房间名不该顺手建出 db 文件
        r4 = run(tmp, "join", "--room", "typo", "--local", "--name", "x")
        self.assertEqual(r4.returncode, 1, r4.stderr)
        self.assertIn("本地无此房间", r4.stderr)
        self.assertFalse((tmp / "chat.db").exists())
        run(tmp, "create", "--local", "--name", "demo")
        r = run(tmp, "join", "--room", "demo", "--name", "x")  # 无 --local，裸名无 CF 房间
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("--local", r.stderr)
        r2 = run(tmp, "join", "--room", "nope", "--local", "--name", "x")
        self.assertIn("本地无此房间", r2.stderr)
        r3 = run(tmp, "join", "--room", "local/demo", "--local", "--name", "x")  # 前缀 + flag 冲突
        self.assertNotEqual(r3.returncode, 0)

    def test_join_explicit_token_skips_local_hint(self):
        # same-named coexistence (spec §5.2): an explicit --token is clear CF
        # intent, so the local-exists hint must not block the CF join
        # 同名共存：显式 --token 是明确的 CF 意图，不得被 --local 提示挡住
        tmp = self.tmp
        run(tmp, "create", "--local", "--name", "demo")
        cfg_before = (tmp / "config.json").read_text()
        r = run(tmp, "join", "--room", "demo", "--token", "bogus", "--name", "x")
        self.assertNotIn("add --local", r.stderr)
        self.assertNotEqual(r.returncode, 0)  # CF call fails fast on the unreachable test server
        self.assertEqual((tmp / "config.json").read_text(), cfg_before)  # nothing written
        w = run(tmp, "who", "--room", "local/demo")
        self.assertEqual(w.returncode, 0, w.stderr)
        self.assertIn("has no peers", w.stdout)  # local db untouched: no phantom peer 'x'

    def test_rotate_reprints_invite(self):
        tmp = self.tmp
        run(tmp, "create", "--local", "--name", "demo", "--purpose", "p1")
        r = run(tmp, "rotate", "--room", "local/demo")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("p1", r.stdout)
        self.assertIn("加入本机房间 demo", r.stdout)

    def test_route_by_key_no_fallback(self):  # Review Focus 5
        tmp = self.tmp
        run(tmp, "create", "--local", "--name", "demo")
        run(tmp, "join", "--room", "demo", "--local", "--name", "cc-dev")
        r = run(tmp, "send", "--room", "demo", "--from", "cc-dev", "--to", "agy", "hi")
        self.assertNotEqual(r.returncode, 0)  # 裸名无 config 条目 → 不静默回退
        self.assertIn("no room token", r.stderr)

    def test_validation(self):
        tmp = self.tmp
        r0 = run(tmp, "join", "--room", "Bad Name", "--local", "--name", "x")
        self.assertEqual(r0.returncode, 1)
        self.assertIn("invalid room name", r0.stderr)
        run(tmp, "create", "--local", "--name", "demo")
        run(tmp, "join", "--room", "demo", "--local", "--name", "cc-dev")
        big = "x" * (MAX_MESSAGE_BYTES + 1)
        r = run(tmp, "send", "--room", "local/demo", "--from", "cc-dev", "--to", "agy", big)
        self.assertIn("message too large", r.stderr)
        r2 = run(tmp, "send", "--room", "local/demo", "--from", "all", "--to", "agy", "x")
        self.assertIn("invalid sender name", r2.stderr)
        r3 = run(tmp, "wait", "--room", "local/demo", "--me", "Bad Name", "--timeout", "1")
        self.assertEqual(r3.returncode, 1)
        self.assertIn("invalid peer name", r3.stderr)
        r4 = run(tmp, "history", "--room", "local/demo", "--me", "Bad Name")
        self.assertEqual(r4.returncode, 1)
        self.assertIn("invalid peer name", r4.stderr)

    def test_close_without_db_is_idempotent(self):
        # closing a nonexistent local room on a fresh machine: no db created
        # 新机器上关一个不存在的本地房间：不建 db，直接幂等报 closed
        tmp = self.tmp
        r = run(tmp, "close", "--room", "local/never-was")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("closed", r.stdout)
        self.assertFalse((tmp / "chat.db").exists())

    def test_send_missing_db_room_reports_closed(self):
        # config entry survives but the db file is gone (deleted / rolled back):
        # report closed like wait does instead of recreating the db
        # config 条目还在但 db 文件没了：按 closed 报错，不重建 db 写孤儿行
        tmp = self.tmp
        run(tmp, "create", "--local", "--name", "demo")
        run(tmp, "join", "--room", "demo", "--local", "--name", "cc-dev")
        os.remove(tmp / "chat.db")
        r = run(tmp, "send", "--room", "local/demo", "--from", "cc-dev", "--to", "all", "hi")
        self.assertEqual(r.returncode, 2)
        self.assertIn("room closed by its owner", r.stderr)
        self.assertFalse((tmp / "chat.db").exists())  # no db recreated for the orphan write

    def test_join_note_truncated_to_200(self):
        # CF room.ts truncates device to 40 and note to 200; local mirrors it
        # 与 CF 同款：device 截 40，note 截 200
        tmp = self.tmp
        run(tmp, "create", "--local", "--name", "demo")
        r = run(tmp, "join", "--room", "demo", "--local", "--name", "cc-dev", "--note", "n" * 250)
        self.assertEqual(r.returncode, 0, r.stderr)
        w = run(tmp, "who", "--room", "local/demo")
        self.assertIn("(" + "n" * 200 + ")", w.stdout)
        self.assertNotIn("n" * 201, w.stdout)

    def test_send_trims_targets_and_rejects_blank_text(self):
        # CF str() trims from/to/text server-side; local mirrors it
        # 与 CF 同款：from/to 逐项去空白、纯空白文本按空消息拒绝
        tmp = self.tmp
        run(tmp, "create", "--local", "--name", "demo")
        run(tmp, "join", "--room", "demo", "--local", "--name", "cc-dev")
        r = run(tmp, "send", "--room", "local/demo", "--from", " cc-dev ", "--to", " agy , agy ", "hello")
        self.assertEqual(r.returncode, 0, r.stderr)
        h = run(tmp, "history", "--room", "local/demo", "--me", "agy")
        self.assertEqual(h.stdout.count("hello"), 1)  # duplicate targets collapse to one row
        r2 = run(tmp, "send", "--room", "local/demo", "--from", "cc-dev", "--to", "agy", "   ")
        self.assertNotEqual(r2.returncode, 0)
        self.assertIn("empty message", r2.stderr)

    def test_missing_room(self):  # config 条目缺失 → 报先 join，不写孤儿行
        tmp = self.tmp
        r = run(tmp, "send", "--room", "local/never-created", "--from", "x", "--to", "all", "hi")
        self.assertEqual(r.returncode, 1)
        self.assertIn("no local room", r.stderr)
        r2 = run(tmp, "wait", "--room", "local/never-created", "--me", "x", "--timeout", "1")
        self.assertEqual(r2.returncode, 1)
        self.assertIn("no local room", r2.stderr)
        # entry check runs before any db access: no db file may appear
        # 条目检查先于任何 db 操作，不能顺手建出 db 文件
        self.assertFalse((tmp / "chat.db").exists())

    def test_close_and_leave(self):
        tmp = self.tmp
        run(tmp, "create", "--local", "--name", "demo")
        run(tmp, "join", "--room", "demo", "--local", "--name", "cc-dev")
        run(tmp, "leave", "--room", "local/demo", "--me", "cc-dev")
        self.assertNotIn("cc-dev", run(tmp, "who", "--room", "local/demo").stdout)
        run(tmp, "close", "--room", "local/demo")
        self.assertIn("closed", run(tmp, "close", "--room", "local/demo").stdout)  # 幂等：已无房间也报 closed


class TestLocalWait(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)

    def _fixture(self):
        """create demo + join cc-dev（cursor=maxId=0），三个 wait 场景共用。"""
        tmp = self.tmp
        run(tmp, "create", "--local", "--name", "demo")
        run(tmp, "join", "--room", "demo", "--local", "--name", "cc-dev")

    def test_wait_drains_backlog_then_persists_cursor(self):
        # create + join cc-dev（cursor=maxId）+ agy join 后 send 'offline-1'（to cc-dev）
        # 文本用 offline-1 对齐 smoke.sh clerk cli 段用词
        tmp = self.tmp
        self._fixture()
        run(tmp, "join", "--room", "demo", "--local", "--name", "agy")
        s = run(tmp, "send", "--room", "local/demo", "--from", "agy", "--to", "cc-dev", "offline-1")
        self.assertEqual(s.returncode, 0, s.stderr)
        r = run(tmp, "wait", "--room", "local/demo", "--me", "cc-dev", "--timeout", "10")
        self.assertIn("offline-1", r.stdout)
        self.assertNotIn("TIMEOUT", r.stdout)
        self.assertEqual(r.returncode, 0)
        cfg = json.loads((tmp / "config.json").read_text())
        self.assertEqual(cfg["rooms"]["local/demo"]["peers"]["cc-dev"]["cursor"], 1)
        r2 = run(tmp, "wait", "--room", "local/demo", "--me", "cc-dev", "--timeout", "1")
        self.assertIn("TIMEOUT: no new messages for 'cc-dev' in room 'local/demo' after 1s.", r2.stdout)
        self.assertEqual(r2.returncode, 0)

    def test_wait_closed_exit2(self):
        # 先起 wait（Popen，timeout 15），sleep 1 后另一进程 close
        tmp = self.tmp
        self._fixture()
        db_path = tmp / "chat.db"
        con = sqlite3.connect(db_path)
        since = con.execute(
            "SELECT last_seen FROM peers WHERE room='demo' AND name='cc-dev'"
        ).fetchone()[0]
        con.close()
        p = subprocess.Popen(
            ["uv", "run", "--quiet", "skill/scripts/agmsg_cf.py", "wait",
             "--room", "local/demo", "--me", "cc-dev", "--timeout", "15"],
            cwd=ROOT,
            env=base_env(tmp),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        time.sleep(1.0)
        # wait 进入轮询循环的第一件事是 touch；last_seen 前进证明它已越过 config
        # 读取，之后 close 弹掉条目也不会把它误变成 rc 1（防慢启动抢跑）
        touched = False
        deadline = time.monotonic() + 5.0
        con = sqlite3.connect(db_path)
        while time.monotonic() < deadline:
            row = con.execute(
                "SELECT last_seen FROM peers WHERE room='demo' AND name='cc-dev'"
            ).fetchone()
            if row and row[0] > since:
                touched = True
                break
            time.sleep(0.05)
        con.close()
        self.assertTrue(touched, f"wait never entered its poll loop (rc={p.poll()})")
        run(tmp, "close", "--room", "local/demo")
        rc = p.wait(timeout=5)
        err = p.communicate()[1]
        self.assertEqual(rc, 2, err)
        self.assertIn("error: room closed by its owner", err)

    def test_wait_truncated_warning(self):
        # fixture：agy join 后 send 三条 to cc-dev（text seq1/seq2/seq3，sender != cc-dev 才进 replay）
        # → 直删 db seq 1、2 → config cursor 手动设 1 → wait
        tmp = self.tmp
        self._fixture()
        run(tmp, "join", "--room", "demo", "--local", "--name", "agy")
        for text in ("seq1", "seq2", "seq3"):
            s = run(tmp, "send", "--room", "local/demo", "--from", "agy", "--to", "cc-dev", text)
            self.assertEqual(s.returncode, 0, s.stderr)
        con = sqlite3.connect(tmp / "chat.db")
        con.execute("DELETE FROM messages WHERE room='demo' AND seq IN (1, 2)")
        con.commit()
        con.close()
        cfg_path = tmp / "config.json"
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        cfg["rooms"]["local/demo"]["peers"]["cc-dev"]["cursor"] = 1
        cfg_path.write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        r = run(tmp, "wait", "--room", "local/demo", "--me", "cc-dev", "--timeout", "5")
        self.assertIn("WARNING: 这个房间的部分历史已被清理，补投可能不完整。", r.stderr)
        self.assertIn("seq3", r.stdout)  # 最老剩的那条能收到

    def test_wait_drains_600_multibatch_backlog(self):
        # >500 积压：wait_batch 每批 500，drain 循环必须追平（600 = 500 + 100 两批）。
        # 直连 LocalStore 造数据（快）；只断言行数 + cursor + 首尾各一条，不逐行比。
        tmp = self.tmp
        self._fixture()
        store = LocalStore(tmp / "chat.db")
        for i in range(600):
            store.send("demo", "agy", ["cc-dev"], f"m{i}")
        r = run(tmp, "wait", "--room", "local/demo", "--me", "cc-dev", "--timeout", "10")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("TIMEOUT", r.stdout)
        lines = [ln for ln in r.stdout.splitlines() if ln.strip()]
        self.assertEqual(len(lines), 600)
        self.assertEqual(lines[0].rsplit(": ", 1)[-1], "m0")
        self.assertEqual(lines[-1].rsplit(": ", 1)[-1], "m599")
        cfg = json.loads((tmp / "config.json").read_text())
        self.assertEqual(cfg["rooms"]["local/demo"]["peers"]["cc-dev"]["cursor"], 600)


if __name__ == "__main__":
    unittest.main()
