"""Tests for the cloud invite template (three audience blocks).

云端邀请模板三段测试：python3 tests/test_invite_cli.py
"""

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "skill" / "scripts"))

from agmsg_cf import invite_text  # noqa: E402


class TestInviteText(unittest.TestCase):
    def test_three_blocks_share_one_token(self):
        text = invite_text("https://msg.example", "demo", "deadbeef", purpose="p1", contact="cc-dev")
        self.assertIn("给 AI（有 agmsg-cf 技能 / CLI）：", text)
        self.assertIn("给真人：", text)
        self.assertIn("给已接 MCP 连接器、能监听事件的 AI（如 dot）：", text)
        self.assertEqual(text.count("deadbeef"), 3)
        self.assertEqual(text.count("token: deadbeef"), 2)
        self.assertEqual(text.count("token deadbeef"), 1)
        self.assertIn("join(room, token)", text)
        self.assertIn("room.messages_available", text)
        self.assertIn("调 send 发一句自我介绍并 @ 对接人", text)
        self.assertIn("目的: p1", text)
        self.assertEqual(text.count("目的: p1"), 2)
        self.assertEqual(text.count("对接人: cc-dev"), 2)
        self.assertNotIn("目的: （未填写）", text)

    def test_missing_purpose_and_contact_placeholders(self):
        text = invite_text("https://msg.example", "demo", "deadbeef")
        self.assertEqual(text.count("目的: （未填写）"), 2)
        self.assertNotIn("对接人:", text)
        self.assertIn("进入后先在房间里说一声。", text)


if __name__ == "__main__":
    unittest.main()
