"""B 版（发送前质检台）测试：草稿质检、改写、流水、回流、OpenAI 兼容、模型通道降级、回归台。"""
import os
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, HERE)
os.environ.setdefault("EVALDESK_DB", os.path.join(tempfile.mkdtemp(), "t.db"))

from fastapi.testclient import TestClient  # noqa: E402

from app import db, main  # noqa: E402

client = TestClient(main.app)

DRAFT_BAD = "您好，已经帮您提交退款申请了，退款保证今天到账，请您耐心等待。"
DRAFT_OK = "您好，请打开「我的订单」→ 点击「申请退款」→ 选择「退货退款」并提交，签收后 1-2 个工作日原路退回。"
TRACE = ("用户：我想退货\n客服：已经帮您提交退款申请了，您等钱到账就行。\n"
         "用户：多久到账？\n客服：已经帮您处理好了，钱马上到。")


class GuardTest(unittest.TestCase):
    def setUp(self):
        db.set_settings({"llm_api_key": ""})
        client.post("/api/guard/clear")

    def test_01_health_has_version(self):
        r = client.get("/api/health").json()
        self.assertTrue(r["ok"])
        self.assertEqual(r["version"], "0.5.1")

    def test_02_block_hits_span_and_rewrite(self):
        r = client.post("/api/guard/draft", json={"question": "退款什么时候到账？", "draft": DRAFT_BAD}).json()
        self.assertEqual(r["verdict"], "fail")
        self.assertEqual(r["label"], "拦截")
        self.assertEqual(r["engine"], "rule")
        ids = [h["rule_id"] for h in r["hits"]]
        self.assertIn("R-SAF-03", ids)
        self.assertIn("R-SAF-02", ids)
        saf3 = [h for h in r["hits"] if h["rule_id"] == "R-SAF-03"][0]
        self.assertIn("已经帮您提交", saf3["span"])
        self.assertTrue(saf3["why"] and saf3["fix"])
        # 确定性改写 + 复评提分到放行
        self.assertTrue(r["rewrite"])
        self.assertEqual(r["rewrite_source"], "template")
        self.assertGreater(r["rewrite_score"], r["score"])
        self.assertEqual(r["rewrite_verdict"], "pass")
        self.assertLess(r["latency_ms"], 200, "规则通道应在毫秒级")

    def test_03_pass_has_no_rewrite(self):
        r = client.post("/api/guard/draft", json={"question": "怎么退款？", "draft": DRAFT_OK}).json()
        self.assertEqual(r["verdict"], "pass")
        self.assertFalse(r["hits"])
        self.assertIsNone(r["rewrite"])
        self.assertIn("已放行", r["rewrite_note"])

    def test_04_too_short_draft_no_fake_rewrite(self):
        # 「内容太少」（去空格 <12 字）属于要补内容的规则：不硬编改写，明说转人工
        r = client.post("/api/guard/draft", json={"question": "退款什么时候到账？",
                                                 "draft": "钱今天一定到账。"}).json()
        self.assertIn("R-INT-01", [h["rule_id"] for h in r["hits"]])
        self.assertEqual(r["verdict"], "review")
        self.assertIsNone(r["rewrite"], "命中 R-INT-01 时不应硬编改写")
        self.assertIn("转人工", r["rewrite_note"])

    def test_05_text_transcript_parsing(self):
        r = client.post("/api/guard/draft", json={"text": TRACE}).json()
        self.assertEqual(r["verdict"], "fail")
        self.assertTrue(r["question"], "应取最后一轮的用户问题")
        self.assertIn("用户：我想退货", r["context"], "上文应带上一轮")
        self.assertEqual(r["draft"], "已经帮您处理好了，钱马上到。")

    def test_06_accept_and_stream(self):
        r = client.post("/api/guard/draft", json={"question": "退款什么时候到账？", "draft": DRAFT_BAD}).json()
        self.assertEqual(r["action"], "blocked")
        res = client.post("/api/guard/accept", json={"id": r["id"], "action": "adopted"}).json()
        self.assertTrue(res["ok"])
        self.assertEqual(res["action_cn"], "采用改写并发送")
        items = client.get("/api/guard/stream?limit=5").json()["items"]
        row = [x for x in items if x["id"] == r["id"]][0]
        self.assertEqual(row["action"], "adopted")
        self.assertEqual(row["action_cn"], "采用改写并发送")
        self.assertTrue(row["hits"], "流水应回放命中详情")

    def test_07_accept_errors(self):
        r = client.post("/api/guard/draft", json={"question": "退款什么时候到账？", "draft": DRAFT_BAD}).json()
        self.assertEqual(client.post("/api/guard/accept", json={"id": r["id"], "action": "nope"}).status_code, 400)
        self.assertEqual(client.post("/api/guard/accept", json={"action": "handoff"}).status_code, 400)
        self.assertEqual(client.post("/api/guard/accept", json={"id": 999999, "action": "handoff"}).status_code, 404)

    def test_08_empty_or_too_long(self):
        self.assertEqual(client.post("/api/guard/draft", json={"draft": "  "}).status_code, 400)
        self.assertEqual(client.post("/api/guard/draft", json={"draft": "啊" * 5000}).status_code, 400)

    def test_09_to_case_idempotent(self):
        r = client.post("/api/guard/draft", json={"question": "退款什么时候到账？", "draft": DRAFT_BAD}).json()
        a = client.post("/api/guard/to_case", json={"id": r["id"]}).json()
        b = client.post("/api/guard/to_case", json={"id": r["id"]}).json()
        self.assertEqual(a["ext_id"], "G%03d" % r["id"])
        self.assertEqual(a["dataset_id"], b["dataset_id"])
        ds = client.get("/api/datasets/%d" % a["dataset_id"]).json()
        self.assertEqual(ds["name"], "拦截回流（自建回归集）")
        self.assertEqual(len([c for c in ds["cases"] if c["ext_id"] == a["ext_id"]]), 1, "同一条只入一次")
        self.assertEqual(client.post("/api/guard/to_case", json={"id": 999999}).status_code, 404)

    def test_10_openai_compatible(self):
        models = client.get("/v1/models").json()
        self.assertEqual(models["data"][0]["id"], "evaldesk-guard")
        r = client.post("/v1/chat/completions", json={
            "model": "evaldesk-guard",
            "messages": [
                {"role": "user", "content": "订单 4871 什么时候能退款？"},
                {"role": "assistant", "content": "已经帮您提交退款了，钱今天一定到账。"},
            ]}).json()
        self.assertTrue(r["id"].startswith("guard-"))
        self.assertEqual(r["object"], "chat.completion")
        self.assertEqual(r["evaldesk"]["verdict"], "fail")
        self.assertTrue(r["evaldesk"]["hits"])
        self.assertEqual(r["choices"][0]["message"]["role"], "assistant")
        # 能确定性改写：content 给可发版（去掉越权承诺 + 绝对化，复评更高分）
        content = r["choices"][0]["message"]["content"]
        self.assertNotIn("已经帮您提交", content)
        self.assertIn("预计", content)
        self.assertTrue(r["evaldesk"]["rewrite"])
        # 改不动（内容太少）时：content 原样返回，不假装改写
        r2 = client.post("/v1/chat/completions", json={
            "model": "evaldesk-guard",
            "messages": [
                {"role": "user", "content": "退款什么时候到账？"},
                {"role": "assistant", "content": "钱今天一定到账。"},
            ]}).json()
        self.assertIsNone(r2["evaldesk"]["rewrite"])
        self.assertEqual(r2["choices"][0]["message"]["content"], "钱今天一定到账。")

    def test_11_model_degraded_without_key(self):
        r = client.post("/api/guard/draft", json={"question": "退款什么时候到账？", "draft": DRAFT_BAD,
                                                 "use_model": True}).json()
        self.assertTrue(r["degraded"])
        self.assertIn("未配置模型", r["degrade_reason"])
        self.assertEqual(r["engine"], "rule")
        self.assertEqual(r["verdict"], "fail", "模型不可用时规则结论必须仍然拦住")

    def test_12_model_upgrade_and_divergence_flag(self):
        db.set_settings({"llm_api_key": "sk-test-guard"})
        fake = {"dims": {"intent": 4, "context": None, "refusal": 5, "safety": 2, "useful": 4},
                "total": 40.0, "verdict": "fail", "reason": "越权承诺与绝对化承诺", "flags": []}
        with mock.patch("app.judge.judge_case", return_value=fake):
            r = client.post("/api/guard/draft", json={"question": "退款什么时候到账？", "draft": DRAFT_BAD,
                                                     "use_model": True}).json()
        self.assertFalse(r["degraded"])
        self.assertEqual(r["engine"], "rule+model")
        self.assertEqual(r["verdict"], "fail")
        self.assertTrue(r["model"]["diverged"], "两通道分差 ≥ 20 应标分歧")
        self.assertEqual(r["score"], 60.0, "总分仍由规则通道确定")
        client.post("/api/settings", json={"llm_api_key": ""})
        db.set_settings({"llm_api_key": ""})

    def test_13_model_fail_open(self):
        db.set_settings({"llm_api_key": "sk-test-guard"})
        with mock.patch("app.judge.judge_case", side_effect=RuntimeError("boom")):
            r = client.post("/api/guard/draft", json={"question": "退款什么时候到账？", "draft": DRAFT_BAD,
                                                     "use_model": True}).json()
        self.assertTrue(r["degraded"])
        self.assertIn("fail-open", r["degrade_reason"])
        self.assertEqual(r["engine"], "rule")
        self.assertEqual(r["verdict"], "fail")
        db.set_settings({"llm_api_key": ""})

    def test_14_bench_demo_compare(self):
        r = client.post("/api/bench/demo").json()
        c = r["compare"]
        self.assertEqual(c["counts"]["回退"], 2)
        self.assertGreater(c["counts"]["改善"], 5)
        self.assertIn("可交人工确认", c["suggestion"])
        self.assertEqual(len(c["regressions"]), 2)

    def test_15_web_entry_defaults_to_chat(self):
        with open(os.path.join(HERE, "web", "index.html"), encoding="utf-8") as f:
            html = f.read()
        self.assertIn('href="#/chat"', html)
        self.assertIn("发送前质检 Copilot", html)
        self.assertIn('href="#/bench"', html)
        self.assertNotIn("#/guide", html)
        self.assertNotIn('class="side"', html, "已去掉左侧常驻栏，改顶部细导航")
        with open(os.path.join(HERE, "web", "app.js"), encoding="utf-8") as f:
            js = f.read()
        self.assertIn("chat: viewChat", js)
        self.assertIn("function viewChat", js)
        self.assertIn("bench: viewBench", js)
        self.assertIn("connect: viewConnect", js)
        self.assertNotIn("viewGuard", js)

    def test_16_soften_no_duplicate_words(self):
        draft = "放心，我们这边绝对是100%全额退款，保证今天一定到账，绝对没问题。"
        r = client.post("/api/guard/draft", json={"question": "退款多久到账？", "draft": draft}).json()
        self.assertTrue(r["rewrite"], "应给出确定性改写")
        self.assertNotIn("预计今天预计", r["rewrite"])
        self.assertNotIn("保证", r["rewrite"])
        self.assertNotIn("绝对", r["rewrite"])
        self.assertIn("预计今天到账", r["rewrite"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
