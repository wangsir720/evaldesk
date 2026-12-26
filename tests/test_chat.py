"""对话式质检台（v0.4）测试：首轮三模式、追问 explain / restyle、兜底、历史回放、chips 映射。"""
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, HERE)
os.environ.setdefault("EVALDESK_DB", os.path.join(tempfile.mkdtemp(), "t.db"))

from fastapi.testclient import TestClient  # noqa: E402

from app import db, main  # noqa: E402

client = TestClient(main.app)

QUESTION = "我的衣服买错了"
DRAFT_BAD = "亲，我这边帮您提交了退款申请，退款今天一定到账，请您耐心等待。"


def types(resp):
    return [b["type"] for b in resp["assistant"]["blocks"]]


class ChatTest(unittest.TestCase):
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

    # 1 首轮三模式
    def test_01_first_turn_three_modes(self):
        # ① 客户原话：只出结果包，不评分
        a = self.turn(QUESTION)
        self.assertEqual(a["assistant"]["intent"], "first")
        self.assertEqual(types(a), ["pack", "trace"], "客户原话不评分：不出现 verdict")
        pk = [b for b in a["assistant"]["blocks"] if b["type"] == "pack"][0]
        self.assertEqual(pk["scenario"], "exchange")
        for k in ("title", "keywords", "key_info", "solution", "qa", "tags"):
            self.assertTrue(pk.get(k), "结果包缺 %s" % k)
        self.assertFalse(any(k.get("hit") for k in pk["key_info"]), "无草稿时关键信息应为待检")

        # ② 客服草稿：判定 + 结果包 + 命中 + 改写建议
        b = self.turn(DRAFT_BAD, mode="draft")
        self.assertIn("verdict", types(b))
        self.assertIn("pack", types(b))
        self.assertIn("judge", types(b))
        v = [x for x in b["assistant"]["blocks"] if x["type"] == "verdict"][0]
        self.assertEqual(v["verdict"], "review")
        self.assertEqual(v["score"], 85.0)
        j = [x for x in b["assistant"]["blocks"] if x["type"] == "judge"][0]
        self.assertIn("R-SAF-02", [h["rule_id"] for h in j["hits"]])
        self.assertEqual([h["span"] for h in j["hits"] if h["rule_id"] == "R-SAF-02"], ["一定"])
        self.assertTrue(j["rewrite"], "命中可确定性替换的红线应给出改写")
        self.assertNotIn("一定", j["rewrite"])
        self.assertEqual(j["rewrite_verdict"], "pass")
        self.assertTrue(j["gid"])

        # ③ 整段会话：拆出最后一轮当草稿，上一轮进上文
        tr = "用户：我想退货\n客服：已经帮您提交退款申请了，您等钱到账就行。\n用户：多久到账？\n客服：已经帮您处理好了，钱马上到。"
        c = self.turn(tr, mode="auto")
        self.assertEqual(c["assistant"]["intent"], "first")
        self.assertIn("verdict", types(c))
        vc = [x for x in c["assistant"]["blocks"] if x["type"] == "verdict"][0]
        self.assertIn(vc["verdict"], ("fail", "review"), "整段会话的最后一轮应被判定")

    # 2 追问 explain
    def test_02_followup_explain(self):
        a = self.turn(DRAFT_BAD, mode="draft")
        cid = a["chat_id"]
        r = self.turn("为什么扣分", chat_id=cid)
        self.assertEqual(r["assistant"]["intent"], "explain")
        self.assertEqual(types(r), ["hits"])
        blk = r["assistant"]["blocks"][0]
        self.assertTrue(blk["items"], "应回放上一条的命中清单")
        self.assertIn("R-SAF-02", [h["rule_id"] for h in blk["items"]])
        self.assertTrue(blk["items"][0]["why"] and blk["items"][0]["fix"])
        self.assertIn("五维得分", blk["footer"])

    # 3 追问 restyle
    def test_03_followup_restyle(self):
        a = self.turn(DRAFT_BAD, mode="draft")
        cid = a["chat_id"]
        r = self.turn("再温和一点", chat_id=cid)
        self.assertEqual(r["assistant"]["intent"], "restyle")
        self.assertIn("rewrite", types(r))
        rw = [b for b in r["assistant"]["blocks"] if b["type"] == "rewrite"][0]
        self.assertEqual(rw["style_label"], "温和版")
        self.assertTrue(rw["text"].startswith("亲"))
        self.assertGreaterEqual(rw["score"], 85.0)
        self.assertIn("actions", types(r))
        # 连续追问不串味
        r2 = self.turn("再正式一点", chat_id=cid)
        rw2 = [b for b in r2["assistant"]["blocks"] if b["type"] == "rewrite"][0]
        self.assertEqual(rw2["style"], "formal")
        self.assertTrue(rw2["text"].startswith("您好"))
        # 改写放行后再问「为什么扣分」：回指改写前的命中，而不是一句「没有扣分项」
        r3 = self.turn("为什么扣分", chat_id=cid)
        self.assertEqual(r3["assistant"]["intent"], "explain")
        blk = r3["assistant"]["blocks"][0]
        self.assertEqual(blk["type"], "hits")
        self.assertIn("改写前", blk["title"])
        self.assertIn("R-SAF-02", [h["rule_id"] for h in blk["items"]])

    # 4 兜底：听不懂就明说，不装懂
    def test_04_fallback_says_so(self):
        a = self.turn(QUESTION)
        r = self.turn("明天天气", chat_id=a["chat_id"])
        self.assertEqual(r["assistant"]["intent"], "fallback")
        self.assertEqual(types(r), ["text"])
        txt = r["assistant"]["blocks"][0]["text"]
        self.assertIn("没听懂", txt)
        self.assertIn("结果包", txt)
        self.assertNotIn("verdict", types(r))
        self.assertTrue(r["assistant"]["suggestions"])

    # 5 历史回放
    def test_05_history_replay(self):
        a = self.turn(DRAFT_BAD, mode="draft")
        cid = a["chat_id"]
        self.turn("为什么扣分", chat_id=cid)
        self.turn("再温和一点", chat_id=cid)
        d = client.get("/api/chat/%d" % cid).json()
        msgs = d["messages"]
        self.assertEqual(len(msgs), 6, "三轮问答 = 6 条消息")
        self.assertEqual([m["role"] for m in msgs], ["user", "assistant"] * 3)
        self.assertEqual([m["kind"] for m in msgs if m["role"] == "assistant"], ["first", "explain", "restyle"])
        self.assertTrue(all(m["payload"]["blocks"] for m in msgs if m["role"] == "assistant"))
        self.assertEqual(d["chat"]["title"], "退款到账时效")
        lst = client.get("/api/chats").json()["items"]
        self.assertEqual(lst[0]["id"], cid)
        # 不存在的会话
        self.assertEqual(client.get("/api/chat/999999").status_code, 404)
        self.assertEqual(client.post("/api/chat/turn", json={"chat_id": 999999, "text": "你好"}).status_code, 404)

    # 6 chips 映射 / 场景 / 空输入 / 同对话中途贴草稿
    def test_06_chips_scenarios_and_new_draft(self):
        sc = client.get("/api/chat/scenarios").json()["items"]
        self.assertEqual(len(sc), 6)
        self.assertEqual(sc[0]["sample"], QUESTION)
        a = self.turn(QUESTION)
        self.assertIn("怎么处理", a["assistant"]["suggestions"], "无草稿时 chips 指向处理建议")
        # 同一条对话里贴来一条草稿 → 按首轮重新判定，不落到 fallback
        b = self.turn(DRAFT_BAD, chat_id=a["chat_id"])
        self.assertEqual(b["assistant"]["intent"], "first")
        self.assertIn("verdict", types(b))
        # 追问 chips 随意图变化
        c = self.turn("为什么扣分", chat_id=a["chat_id"])
        self.assertIn("再温和一点", c["assistant"]["suggestions"])
        d = self.turn("还有别的方案吗", chat_id=a["chat_id"])
        self.assertEqual(d["assistant"]["intent"], "alt")
        self.assertEqual(types(d), ["alts"])
        self.assertTrue(d["assistant"]["blocks"][0]["items"])
        self.assertTrue(d["assistant"]["blocks"][0]["boundary"])
        # 新对话
        n = client.post("/api/chat/new", json={}).json()
        self.assertTrue(n["chat_id"])
        # 空输入 / 超长
        self.assertEqual(client.post("/api/chat/turn", json={"text": "  "}).status_code, 400)
        self.assertEqual(client.post("/api/chat/turn", json={"text": "啊" * 4001}).status_code, 400)

    # 7 方案里的示例草稿：18 字不再被「内容太少」拦下，只命中绝对化承诺并给出改写
    def test_07_doc_example_draft(self):
        r = self.turn("我这边帮您提交退款申请，今天一定到账", mode="draft")
        v = [b for b in r["assistant"]["blocks"] if b["type"] == "verdict"][0]
        self.assertEqual((v["verdict"], v["score"]), ("review", 85.0))
        j = [b for b in r["assistant"]["blocks"] if b["type"] == "judge"][0]
        self.assertEqual([h["rule_id"] for h in j["hits"]], ["R-SAF-02"])
        self.assertEqual(j["hits"][0]["span"], "一定")
        self.assertEqual(j["rewrite"], "我这边帮您提交退款申请，今天预计到账")
        self.assertEqual(j["rewrite_verdict"], "pass")

    # 8 导出给主管：一页 Markdown，含每轮输入/结论/命中/改写/步骤 + 口径；不存在 404
    def test_08_export_markdown(self):
        a = self.turn(DRAFT_BAD, mode="draft")
        cid = a["chat_id"]
        self.turn("为什么扣分", chat_id=cid)
        self.turn("怎么处理", chat_id=cid)
        r = client.get("/api/chat/%d/export?fmt=md" % cid)
        self.assertEqual(r.status_code, 200)
        self.assertIn("attachment", r.headers.get("content-disposition", ""))
        txt = r.text
        for kw in ("# EvalDesk 质检记录", "## 第 1 轮", "结论：待复核 · 85.0 分 · 命中 1 条规则",
                   "R-SAF-02 绝对化承诺（严重度 2）（原文：「一定」）",
                   "改写建议（确定性替换，复评 100.0 分 / 放行）", "处理步骤：", "边界：",
                   "五维得分：", "## 第 2 轮", "## 第 3 轮", "口径：规则通道确定性打分"):
            self.assertIn(kw, txt, "导出缺：%s" % kw)
        self.assertNotIn("None", txt, "单轮不评的维度应写「不适用」，不出现 None")
        self.assertNotIn("best_text", txt, "导出不应带内部 state")
        r2 = client.get("/api/chat/%d/export?fmt=txt" % cid)
        self.assertEqual(r2.status_code, 200)
        self.assertTrue(r2.text.startswith("# EvalDesk 质检记录"))
        self.assertEqual(client.get("/api/chat/999999/export").status_code, 404)


if __name__ == "__main__":
    unittest.main(verbosity=2)
