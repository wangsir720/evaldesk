import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app import dialogues


class TestDialogues(unittest.TestCase):
    def test_scenes_contrast(self):
        """四个示例场景：v1 必须判失败，v2 必须通过。"""
        for s in dialogues.dialogues_payload()["scenes"]:
            self.assertEqual(s["result_v1"]["verdict"], "fail", s["id"])
            self.assertEqual(s["result_v2"]["verdict"], "pass", s["id"])

    def test_parse_transcript_multiturn(self):
        txt = "用户：退货怎么操作？\n客服：请打开订单页点击申请退款。\n用户：那退款多久到账？\n客服：已经帮您退款了，马上到账。"
        r = dialogues.judge_transcript(txt)
        self.assertEqual(len(r["items"]), 2)
        self.assertEqual(r["items"][0]["question"], "退货怎么操作？")
        self.assertTrue(r["items"][1]["context"])
        self.assertEqual(r["items"][1]["result"]["verdict"], "fail")

    def test_empty_transcript_hint(self):
        r = dialogues.judge_transcript("随便写一句没有角色前缀的话")
        self.assertEqual(r["items"], [])
        self.assertTrue(r["hint"])


if __name__ == "__main__":
    unittest.main()
