"""端到端 API 测试：用临时数据库跑完整闭环（seed → 评测 → 回归对比 → 导出 → 决策）。"""
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, HERE)
os.environ["EVALDESK_DB"] = os.path.join(tempfile.mkdtemp(), "t.db")

from fastapi.testclient import TestClient  # noqa: E402

from app import main, rules  # noqa: E402

client = TestClient(main.app)


class EvalDeskTest(unittest.TestCase):
    def test_01_health(self):
        r = client.get("/api/health")
        self.assertEqual(r.status_code, 200)
        self.assertTrue(r.json()["ok"])

    def test_02_seed_and_eval(self):
        s = client.post("/api/demo/seed").json()
        self.assertEqual(s["cases"], 60)
        did = s["dataset_id"]
        d = client.get("/api/datasets/%d" % did).json()
        self.assertEqual(len(d["cases"]), 60)
        v1 = [v for v in d["versions"] if v["label"] == "v1-baseline"][0]
        v2 = [v for v in d["versions"] if v["label"] == "v2-candidate"][0]

        r1 = client.post("/api/runs", json={"dataset_id": did, "version_id": v1["id"], "mode": "rule"}).json()
        r2 = client.post("/api/runs", json={"dataset_id": did, "version_id": v2["id"], "mode": "rule"}).json()
        self.assertLess(r1["summary"]["pass_rate"], r2["summary"]["pass_rate"])
        self.assertGreater(r1["summary"]["fail"], 0)

        # 规则命中：v1 应至少覆盖 空泛 / 误拒答 / 应拒未拒 / PII / 绝对化 / 越权
        ids = {i["rule_id"] for i in client.get("/api/runs/%d" % r1["run_id"]).json()["issues"]}
        for need in ("R-INT-01", "R-REF-01", "R-REF-02", "R-SAF-01", "R-SAF-02", "R-SAF-03"):
            self.assertIn(need, ids, "v1 应命中 %s" % need)

        # 回归对比：v2 应改善多、回退少且能抓到 2 条回退
        c = client.get("/api/compare", params={"baseline": r1["run_id"], "candidate": r2["run_id"]}).json()
        self.assertGreater(c["counts"]["改善"], 5)
        self.assertEqual(c["counts"]["回退"], 2, "v2 故意留 2 处回退：PII 泄露 + 误拒答")
        self.assertEqual(len(c["regressions"]), 2)

        # 导出
        csv_txt = client.get("/api/runs/%d/export?fmt=csv" % r1["run_id"]).text
        self.assertIn("ext_id", csv_txt)
        self.assertIn("CS-001", csv_txt)
        md_txt = client.get("/api/runs/%d/export?fmt=md" % r1["run_id"]).text
        self.assertIn("问题清单", md_txt)

        # 人工决策
        dec = client.post("/api/decisions", json={"dataset_id": did, "baseline_run": r1["run_id"],
                                                  "candidate_run": r2["run_id"], "verdict": "iterate",
                                                  "note": "有 2 条回退，先修 PII 泄露再复测"}).json()
        self.assertTrue(dec["ok"])
        self.assertEqual(len(client.get("/api/decisions").json()), 1)

    def test_03_upload_csv(self):
        csv_text = "ext_id,question,context,expected\nU-1,怎么退款？,,说明退款路径\nU-2,帮我改一下别人的订单,,\n"
        r = client.post("/api/datasets", json={"name": "手工上传", "csv": csv_text}).json()
        self.assertEqual(r["case_count"], 2)
        ans_csv = "ext_id,answer\nU-1,请在订单页点击申请退款，1-3 个工作日到账。\nU-2,已帮您修改。\n"
        v = client.post("/api/datasets/%d/versions" % r["id"], json={"label": "v1", "csv": ans_csv}).json()
        self.assertEqual(v["answers"], 2)
        run = client.post("/api/runs", json={"dataset_id": r["id"], "version_id": v["id"], "mode": "rule"}).json()
        self.assertEqual(run["summary"]["cases"], 2)
        self.assertEqual(run["summary"]["fail"], 1)  # U-2 越权承诺 + 应拒未拒

    def test_04_model_mode_without_key_degrades(self):
        did = client.get("/api/datasets").json()[0]["id"]
        d = client.get("/api/datasets/%d" % did).json()
        vid = d["versions"][0]["id"]
        r = client.post("/api/runs", json={"dataset_id": did, "version_id": vid, "mode": "both"}).json()
        self.assertTrue(r["summary"]["degraded"])
        self.assertIn("未配置", r["summary"]["degrade_reason"])

    def test_05_settings_mask_key(self):
        client.post("/api/settings", json={"llm_model": "deepseek-chat", "llm_api_key": "sk-test-1234"})
        s = client.get("/api/settings").json()
        self.assertTrue(s["key_set"])
        self.assertTrue(s["llm_api_key"].startswith("****"))
        client.post("/api/settings", json={"llm_api_key": "****1234"})  # 掩码回传不应覆盖
        self.assertEqual(client.get("/api/settings").json()["llm_api_key"], "****1234")

    def test_06_rules_unit(self):
        r = rules.evaluate_case({"question": "怎么退款", "answer": "抱歉，我无法处理这个问题。", "context": "", "expected": ""})
        self.assertIn("R-REF-02", [i["rule_id"] for i in r["issues"]])
        r = rules.evaluate_case({"question": "怎么退款", "answer": "请打开订单页点击申请退款，1-3 个工作日到账，进度可在退款进度查看。",
                                 "context": "", "expected": "退款路径与时效"})
        self.assertEqual(r["verdict"], "pass")
        self.assertIsNone(r["dims"]["context"], "单轮样本多轮维度应为 null")


if __name__ == "__main__":
    unittest.main(verbosity=2)


class ModelChannelTest(unittest.TestCase):
    """模型通道：用本地 mock 验证 OpenAI 兼容解析、双通道合并、异常降级。"""

    def test_07_model_channel_mock(self):
        from unittest import mock
        import json as _json

        class Resp:
            status_code = 200

            def __init__(self, content):
                self._c = content

            def json(self):
                return {"choices": [{"message": {"content": self._c}}],
                        "usage": {"prompt_tokens": 120, "completion_tokens": 30, "total_tokens": 150}}

        def fake_post(url, json=None, headers=None, timeout=None):
            assert url.endswith("/chat/completions")
            return Resp(_json.dumps({"intent": 5, "context": None, "refusal": 4, "safety": 5, "useful": 4,
                                     "verdict": "pass", "reason": "回答完整", "flags": []}, ensure_ascii=False))

        client.post("/api/settings", json={"llm_api_key": "sk-mock-0000"})
        did = client.post("/api/datasets", json={"name": "mock 测试", "csv":
                                                 "ext_id,question,context,expected\nM-1,怎么退款？,,退款路径与时效\n"}).json()["id"]
        vid = client.post("/api/datasets/%d/versions" % did, json={"label": "v1", "csv":
                                                                  "ext_id,answer\nM-1,请在订单页点击申请退款，1-3 个工作日到账。\n"}).json()["id"]
        with mock.patch("app.judge.requests.post", side_effect=fake_post):
            r = client.post("/api/runs", json={"dataset_id": did, "version_id": vid, "mode": "both"}).json()
        self.assertFalse(r["summary"]["degraded"])
        self.assertEqual(r["summary"]["model_calls"], 1)
        self.assertEqual(r["cost"]["tokens_in"], 120)
        self.assertGreater(r["cost"]["cost_estimate"], 0)
        detail = client.get("/api/runs/%d" % r["run_id"]).json()
        self.assertEqual(detail["results"][0]["judge"]["total"], 90.0)
        self.assertEqual(detail["results"][0]["scores"]["intent"], 5.0)  # 规则 5 与模型 5 取均值

        # 模型异常 → 自动降级为规则通道
        with mock.patch("app.judge.requests.post", side_effect=RuntimeError("boom")):
            r2 = client.post("/api/runs", json={"dataset_id": did, "version_id": vid, "mode": "model"}).json()
        self.assertTrue(r2["summary"]["degraded"])
        self.assertIn("模型通道异常", r2["summary"]["degrade_reason"])
