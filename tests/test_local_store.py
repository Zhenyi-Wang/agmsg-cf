"""Tests for the LocalStore storage layer (local SQLite backend).

本地存储层单测：python3 tests/test_local_store.py
"""

import multiprocessing
import os
import shutil
import sqlite3
import stat
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "skill" / "scripts"))

from agmsg_cf import (  # noqa: E402
    MAX_HISTORY_LIMIT,
    MAX_MESSAGES_PER_ROOM,
    MAX_MESSAGE_BYTES,
    ONLINE_WINDOW_MS,
    LocalRoomExists,
    LocalStore,
)


def _worker_send(args):
    """One pool worker: its own LocalStore connection, `per` sends as w<index>.

    每个进程各自开连接发送，验证 BEGIN IMMEDIATE 串行化。
    """
    path, index, per = args
    store = LocalStore(Path(path))
    ids = []
    for _ in range(per):
        for m in store.send("conc", f"w{index}", ["all"], "x"):
            ids.append(m["id"])
    return ids


def run_concurrent_sends(path, workers=8, per=25):
    """Create room 'conc', then send concurrently from `workers` processes; return all ids."""
    LocalStore(Path(path)).create_room("conc")
    ctx = multiprocessing.get_context("spawn")
    with ctx.Pool(workers) as pool:
        chunks = pool.map(_worker_send, [(str(path), i, per) for i in range(workers)])
    return [mid for chunk in chunks for mid in chunk]


class TestModuleConstants(unittest.TestCase):
    def test_limits_match_cf(self):
        self.assertEqual(MAX_HISTORY_LIMIT, 500)
        self.assertEqual(MAX_MESSAGES_PER_ROOM, 5000)
        self.assertEqual(ONLINE_WINDOW_MS, 60_000)
        self.assertEqual(MAX_MESSAGE_BYTES, 64 * 1024)


class TestLocalStore(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        self.path = Path(self.dir) / "chat.db"
        self.s = LocalStore(self.path)

    def test_create_and_has(self):
        s = self.s
        s.create_room("demo")
        s.create_room("demo2")
        self.assertTrue(s.has_room("demo"))
        with self.assertRaises(LocalRoomExists) as cm:
            s.create_room("demo")
        self.assertEqual(str(cm.exception), "room already exists")
        self.assertFalse(s.has_room("nope"))

    def test_send_returns_seq_ids(self):
        s = self.s
        s.join("demo", "cc-dev")
        self.assertEqual([m["id"] for m in s.send("demo", "cc-dev", ["all"], "hi")], [1])
        self.assertEqual([m["id"] for m in s.send("demo", "agy", ["a", "b"], "x")], [2, 3])
        self.assertEqual(s.send("demo", "cc-dev", ["all"], "y")[0]["to"], "all")  # all 单行
        # 'all' collapses to a single row; duplicates dropped, order preserved
        self.assertEqual(
            [(m["id"], m["to"]) for m in s.send("demo", "cc-dev", ["all", "a"], "w")],
            [(5, "all")],
        )
        self.assertEqual(
            [(m["id"], m["to"]) for m in s.send("demo", "cc-dev", ["b", "a", "b"], "ord")],
            [(6, "b"), (7, "a")],
        )
        self.assertEqual(set(s.send("demo", "cc-dev", ["all"], "shape")[0]), {"id", "from", "to", "text", "ts"})

    def test_history_includes_own(self):
        # CF history 语义：含自己
        s = self.s
        s.send("demo", "cc-dev", ["all"], "hi")
        self.assertTrue(
            any(m["text"] == "hi" and m["from"] == "cc-dev" for m in s.history("demo", me="cc-dev"))
        )
        # without include_all, history only shows targets addressed to me or 'all'
        s.send("demo", "agy", ["someone-else"], "dm-to-other")
        self.assertFalse(any(m["text"] == "dm-to-other" for m in s.history("demo", me="cc-dev")))

    def test_history_windows(self):
        s = self.s
        for i in range(1, 6):
            s.send("demo", "p", ["all"], f"m{i}")
        self.assertEqual([m["id"] for m in s.history("demo", me="p", after=2, limit=2)], [3, 4])
        # before window: seq < 4, newest first then reversed back to ASC
        self.assertEqual([m["id"] for m in s.history("demo", me="p", before=4, limit=2)], [2, 3])
        self.assertEqual([m["id"] for m in s.history("demo", me="p", tail=True, limit=2)], [4, 5])
        # wait_batch clamps limit the same way history does (0 -> 1)
        self.assertEqual([m["text"] for m in s.wait_batch("demo", "other", after=0, limit=0)], ["m1"])

    def test_replay_excludes_own(self):
        # wait 语义：排除自己
        s = self.s
        s.join("demo", "cc-dev")
        s.join("demo", "agy")
        s.send("demo", "cc-dev", ["all"], "mine")
        s.send("demo", "agy", ["cc-dev"], "dm")
        s.send("demo", "agy", ["all"], "broadcast")
        got = s.wait_batch("demo", "cc-dev", after=0)
        self.assertEqual([m["text"] for m in got], ["dm", "broadcast"])
        self.assertTrue(all(m["from"] != "cc-dev" for m in got))
        # advancing past the last delivered id yields nothing
        self.assertEqual([m["text"] for m in s.wait_batch("demo", "cc-dev", after=got[-1]["id"])], [])

    def test_prune_keeps_5000(self):
        # 直插 5001 条 + send 1 条 = 5002，剪到 5000
        s = self.s
        s.create_room("cap")
        s.join("cap", "p")
        db = sqlite3.connect(s.path)
        db.executemany(
            "INSERT INTO messages(room,seq,sender,target,text,ts) VALUES('cap',?,?,?,?,'1')",
            [(i, "cap", "p" + str(i), "bulk") for i in range(1, 5002)],
        )
        db.commit()
        db.close()
        s.send("cap", "p", ["all"], "new")  # 触发 prune：excess=2，删 seq 1、2
        rows = s.history("cap", me="p", limit=500, include_all=True)  # ASC：最老 500 条
        self.assertEqual(len(rows), 500)
        self.assertEqual(s.min_seq("cap"), 3)  # seq 1、2 被剪
        self.assertEqual(rows[0]["id"], 3)  # 最老存活是 seq 3
        newest = s.history("cap", me="p", limit=1, tail=True)
        self.assertEqual(newest[-1]["text"], "new")  # 最新条活着

    def test_prune_not_at_5000(self):
        # exactly MAX_MESSAGES_PER_ROOM rows survive: the count <= limit branch is a no-op
        s = self.s
        s.create_room("cap")
        db = sqlite3.connect(s.path)
        db.executemany(
            "INSERT INTO messages(room,seq,sender,target,text,ts) VALUES('cap',?,?,?,?,'1')",
            [(i, "cap", "p" + str(i), "bulk") for i in range(1, 5001)],
        )
        db.commit()
        db.close()
        s._prune("cap")  # send-free path that still runs the prune branch
        self.assertEqual(s.min_seq("cap"), 1)  # nothing pruned
        probe = sqlite3.connect(s.path)
        self.assertEqual(
            probe.execute("SELECT COUNT(*) FROM messages WHERE room='cap'").fetchone()[0], 5000
        )
        probe.close()

    def test_concurrent_send_seq_unique(self):
        # multiprocessing 8 进程 × 各 25 次 send（进程内各自 LocalStore(path)）
        ids = run_concurrent_sends(self.path, workers=8, per=25)
        self.assertEqual(len(ids), 200)
        self.assertEqual(len(set(ids)), 200)

    def test_join_and_peers(self):
        s = self.s
        s.join("demo", "cc-dev", note="n", device="mech")
        s.join("demo", "agy")
        ps = {p["name"]: p for p in s.peers("demo")}
        self.assertEqual(ps["cc-dev"]["device"], "mech")
        self.assertEqual(ps["cc-dev"]["note"], "n")
        self.assertTrue(ps["cc-dev"]["online"] and ps["agy"]["online"])  # 刚 touch 过

    def test_rejoin_keeps_device_replaces_note(self):
        # room.ts:95 rule: re-join with an empty device keeps the old device,
        # while note is always replaced by the new value (even when empty)
        s = self.s
        s.join("demo", "cc-dev", note="first", device="mech")
        s.join("demo", "cc-dev", note="second")  # empty device
        p = {q["name"]: q for q in s.peers("demo")}["cc-dev"]
        self.assertEqual(p["device"], "mech")
        self.assertEqual(p["note"], "second")
        s.join("demo", "cc-dev")  # empty note replaces too
        p = {q["name"]: q for q in s.peers("demo")}["cc-dev"]
        self.assertEqual(p["device"], "mech")
        self.assertEqual(p["note"], "")

    def test_leave_close(self):
        s = self.s
        s.join("demo", "cc-dev")
        s.leave("demo", "cc-dev")
        self.assertEqual([p["name"] for p in s.peers("demo")], [])
        s.close("demo")
        self.assertFalse(s.has_room("demo"))

    def test_wal_and_chmod_600(self):
        s = self.s
        probe = sqlite3.connect(s.path)
        self.assertEqual(probe.execute("PRAGMA journal_mode").fetchone()[0], "wal")
        probe.close()
        self.assertEqual(stat.S_IMODE(os.stat(s.path).st_mode), 0o600)
        # sidecars are created during __init__ (schema write / WAL pragma) and must be 600 too
        for suffix in ("-wal", "-shm"):
            side = Path(str(s.path) + suffix)
            self.assertTrue(side.exists(), f"expected {suffix} beside {s.path}")
            self.assertEqual(stat.S_IMODE(side.stat().st_mode), 0o600)


if __name__ == "__main__":
    unittest.main()
