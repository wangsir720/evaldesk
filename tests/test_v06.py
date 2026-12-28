"""输入校验闸（v0.5.1）测试：无关 / 问候 / 过短 / 重复字符被挡下并给引导；正常输入不受影响。"""
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, HERE)
os.environ.setdefault("EVALDESK_DB", os.path.join(tempfile.mkdtemp(), "t.db"))

from fastapi.testclient import TestClient  # noqa: E402

from app import db, main, sop_templates, validate  # noqa: E402

client = TestClient(main.app)

QUESTION = "我的衣服买错了"
DRAFT_BAD = "亲，我这边帮您提交了退款申请，退款今天一定到账，请您耐心等待。"


def types(resp):
    return [b["type"] for b in resp["assistant"]["blocks"]]


class ValidateUnit(unittest.TestCase):
    # 1 单元：结构校验
    def test_01_structure(self):
        self.assertEqual(validate.check_input("   ")["code"], "empty")
        self.assertEqual(validate.check_input("？？？")["code"], "empty")
        self.assertEqual(validate.check_input("啊")["code"], "too_short")
        self.assertEqual(validate.check_input("啊啊啊啊啊")["code"], "repeat")
        self.assertEqual(validate.check_input("123456")["code"], "no_text")
        v = validate.check_input("啊")
        self.assertFalse(v["ok"])
        self.assertTrue(v["hints"])
        self.assertEqual(len(v["examples"]), 6, "每种失败都要带可受理示例")

    # 2 单元：语义域
    def test_02_domain(self):
        ok = ["我的衣服买错了", "退款多久到账？", "物流超时了，还没送到", "你好，我的订单还没发货",
              "发票抬头写错了能重开吗", "密码忘了怎么重置", "设备坏了保修多久"]
        for t in ok:
            v = validate.check_input(t)
            self.assertTrue(v["ok"], "%s 应放行：%s" % (t, v.get("code")))
        self.assertTrue(validate.check_input(DRAFT_BAD)["ok"], "草稿标记应放行")
        self.assertTrue(validate.check_input("用户：我想退货\n客服：好的")["ok"], "整段会话应放行")
        self.assertTrue(validate.check_input("你在干嘛你", mode="draft")["ok"], "显式草稿模式放行，交给 guard 判")
        self.assertEqual(validate.check_input("你在干嘛你")["code"], "greeting")
        self.assertEqual(validate.check_input("明天天气怎么样")["code"], "greeting")
        self.assertEqual(validate.check_input("帮我写首诗")["code"], "off_topic")
        self.assertEqual(validate.check_input("async def foo(): pass")["code"], "off_topic")
        self.assertTrue(validate.check_input("where is my order")["ok"], "英文客服词放行")

    # 3 场景匹配不再回落第一个场景
    def test_03_match_no_fallback(self):
        self.assertIsNone(sop_templates.match("你在干嘛你"))
        self.assertIsNone(sop_templates.match(""))
        self.assertEqual(sop_templates.match("我的衣服买错了")["key"], "exchange")
        self.assertIsNone(sop_templates.get("nope"))


class ValidateChat(unittest.TestCase):
    def setUp(self):
        db.set_settings({"llm_api_key": ""})
        client.post("/api/chat/clear")

    def turn(self, text, chat_id=None, mode="auto"):
        body = {"text": text, "mode": mode}
        if chat_id:
            body["chat_id"] = chat_id
        r = client.post("/api/chat/turn", json=body)
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    # 4 复现用户截图：无关输入不再出「衣服买错」结果包
    def test_04_irrelevant_rejected(self):
        r = self.turn("你在干嘛你")
        a = r["assistant"]
        self.assertEqual(a["intent"], "reject")
        self.assertEqual(types(r), ["reject"], "不得出现 pack / verdict")
        b = a["blocks"][0]
        self.assertEqual(b["code"], "greeting")
        self.assertIn("不是客服会话", b["title"])
        self.assertIn("不给你编一个场景", b["message"])
        self.assertEqual(len(b["examples"]), 6)
        self.assertEqual(a["suggestions"], [], "示例已放进卡片，不再重复出一排 chips")
        # 会话标题与场景不得写成「衣服买错 / 退换货处理」
        d = client.get("/api/chat/%d" % r["chat_id"]).json()
        self.assertNotIn("衣服", d["chat"]["scenario"] or "")
        self.assertNotEqual(d["chat"]["scenario"], "exchange")

    # 5 结构失败也走同一张引导卡
    def test_05_structure_rejected_in_chat(self):
        r = self.turn("？？？")
        self.assertEqual(r["assistant"]["intent"], "reject")
        self.assertEqual(r["assistant"]["blocks"][0]["code"], "empty")
        r2 = self.turn("啊啊啊啊啊")
        self.assertEqual(r2["assistant"]["blocks"][0]["code"], "repeat")

    # 6 正常输入不受影响
    def test_06_valid_still_works(self):
        a = self.turn(QUESTION)
        self.assertEqual(a["assistant"]["intent"], "first")
        pk = [b for b in a["assistant"]["blocks"] if b["type"] == "pack"][0]
        self.assertEqual(pk["scenario"], "exchange")
        b = self.turn(DRAFT_BAD, mode="draft")
        self.assertIn("verdict", types(b))
        v = [x for x in b["assistant"]["blocks"] if x["type"] == "verdict"][0]
        self.assertEqual((v["verdict"], v["score"]), ("review", 85.0))

    # 7 被挡下之后：再贴有效输入 → 按首轮正常出结果包；问「为什么扣分」→ 走解释而不是再拒
    def test_07_recover_after_reject(self):
        a = self.turn("你在干嘛你")
        cid = a["chat_id"]
        b = self.turn(QUESTION, chat_id=cid)
        self.assertEqual(b["assistant"]["intent"], "first")
        self.assertIn("pack", types(b))
        c = self.turn("为什么扣分", chat_id=cid)
        self.assertEqual(c["assistant"]["intent"], "explain")
        # 另一条：被挡下后问「为什么扣分」，没有草稿，给解释而不是再次 reject
        d = self.turn("你在干嘛你")
        e = self.turn("为什么扣分", chat_id=d["chat_id"])
        self.assertEqual(e["assistant"]["intent"], "explain")

    # 8 命中客服域词但没命中场景词：出判定但不出场景方案（不编）
    def test_08_domain_without_scenario(self):
        r = self.turn("商品质量有问题，怎么处理？")
        self.assertEqual(r["assistant"]["intent"], "first")
        pk = [b for b in r["assistant"]["blocks"] if b["type"] == "pack"][0]
        self.assertEqual(pk["scenario"], "")
        self.assertEqual(pk["scenario_label"], "未识别场景")
        self.assertEqual(pk["solution"]["steps"], [])
        self.assertEqual(pk["qa"], [])
        self.assertIn("未命中 6 个场景模板", pk["solution"]["boundary"])
        # 追问备选方案 / 处理步骤：明说没有场景，不回落
        alt = self.turn("还有别的方案吗", chat_id=r["chat_id"])
        self.assertEqual(alt["assistant"]["intent"], "alt")
        self.assertIn("没有识别出场景", alt["assistant"]["blocks"][0]["text"])
        nxt = self.turn("怎么处理", chat_id=r["chat_id"])
        self.assertIn("没有识别出场景", nxt["assistant"]["blocks"][0]["text"])

    # 9 草稿模式下的无关文本：不拒，交给 guard 判（用户自己说这是草稿）
    def test_09_draft_mode_still_judged(self):
        r = self.turn("你在干嘛你", mode="draft")
        self.assertEqual(r["assistant"]["intent"], "first")
        self.assertIn("verdict", types(r))
        pk = [b for b in r["assistant"]["blocks"] if b["type"] == "pack"][0]
        self.assertEqual(pk["scenario"], "", "草稿里没有场景词，不得回落到衣服买错")

    # 10 导出：校验轮写进 Markdown，且不含内部 state
    def test_10_export(self):
        r = self.turn("你在干嘛你")
        md = client.get("/api/chat/%d/export?fmt=md" % r["chat_id"]).text
        self.assertIn("输入校验未通过", md)
        self.assertIn("未受理", md)
        self.assertNotIn("rejected", md)

    # 11 能力说明：首轮问「你能干嘛」给能力说明而不是拒
    def test_11_help_first_turn(self):
        r = self.turn("你能干嘛")
        self.assertEqual(r["assistant"]["intent"], "help")
        self.assertIn("只受理客服会话", r["assistant"]["blocks"][0]["text"])


if __name__ == "__main__":
    unittest.main()
