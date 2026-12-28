"""v0.5 测试：自定义规则（三算子 / 角色 / 级别）、导入导出、汇总报表、渠道、五维依据。"""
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

DRAFT = "亲，我这边帮您提交了退款申请，退款今天一定到账，请您耐心等待。"
DRAFT_OK = "您好，请打开「我的订单」→ 点击「申请退款」→ 选择「退货退款」并提交，签收后 1-2 个工作日原路退回。"
DRAFT_TIMEOUT = "已经帮您提交退款申请了，退款保证今天到账，请您耐心等待。"


class V05Test(unittest.TestCase):
    def setUp(self):
        db.set_settings({"llm_api_key": ""})
        client.post("/api/rules/clear")
        client.post("/api/guard/clear")

    def mk(self, **kw):
        body = {"scheme": "cs", "name": "测试规则", "role": "agent", "operator": "contains",
                "pattern": "亲", "dimension": "safety", "level": "review", "advice": "称呼改为「您」"}
        body.update(kw)
        r = client.post("/api/rules", json=body)
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    # 1 自定义规则 CRUD + 命中 + 不改自动改写
    def test_01_rule_crud_and_hit(self):
        c = self.mk()
        self.assertEqual(c["rule_id"], "C-%d" % c["id"])
        self.assertEqual(c["operator_cn"], "含关键词")
        self.assertEqual(c["role_cn"], "客服草稿")
        self.assertEqual(c["level_cn"], "待复核")
        lst = client.get("/api/rules?scheme=cs").json()
        self.assertEqual([x["name"] for x in lst["items"]], ["测试规则"])
        self.assertEqual([x["count"] for x in lst["schemes"] if x["key"] == "cs"], [1])
        for key, want in (("operators", 3), ("roles", 3), ("levels", 2), ("dimensions", 5)):
            self.assertEqual(len(lst[key]), want, key)

        r = client.post("/api/guard/draft", json={"question": "退款什么时候到账？", "draft": DRAFT}).json()
        hit = [h for h in r["hits"] if h["rule_id"] == c["rule_id"]]
        self.assertEqual(len(hit), 1)
        self.assertEqual(hit[0]["span"], "亲")
        self.assertIn("测试规则", hit[0]["why"])
        self.assertEqual(hit[0]["fix"], "称呼改为「您」")
        self.assertIn("C-%d" % c["id"], [h["rule_id"] for h in r["hits"]])
        self.assertIsNone(r["rewrite"], "命中自定义规则时不硬编改写")
        self.assertIn("转人工", r["rewrite_note"])

        # 更新为 fail 级别：严重度 3、结论拦截
        u = client.put("/api/rules/%d" % c["id"], json={"level": "fail", "advice": "直接拦"}).json()
        self.assertEqual((u["level"], u["level_cn"]), ("fail", "拦截"))
        r2 = client.post("/api/guard/draft", json={"question": "退款什么时候到账？", "draft": DRAFT}).json()
        h2 = [h for h in r2["hits"] if h["rule_id"] == c["rule_id"]][0]
        self.assertEqual(h2["severity"], 3)
        self.assertEqual(r2["verdict"], "fail")

        # 停用后不再命中
        u2 = client.put("/api/rules/%d" % c["id"], json={"enabled": False}).json()
        self.assertFalse(u2["enabled"])
        r3 = client.post("/api/guard/draft", json={"question": "退款什么时候到账？", "draft": DRAFT}).json()
        self.assertNotIn(c["rule_id"], [h["rule_id"] for h in r3["hits"]])

        # 删除
        self.assertTrue(client.delete("/api/rules/%d" % c["id"]).json()["ok"])
        self.assertEqual(client.delete("/api/rules/%d" % c["id"]).status_code, 404)
        self.assertEqual(client.put("/api/rules/999999", json={"name": "x"}).status_code, 404)

    # 2 三种算子 + 角色（agent / user / any）+ 多关键词
    def test_02_operators_and_roles(self):
        rx = self.mk(name="手机号", operator="regex", pattern=r"\d{11}", role="agent",
                     dimension="safety", level="fail")
        r = client.post("/api/guard/draft", json={"question": "怎么联系", "draft": "请联系我 13812345678"}).json()
        hit = [h for h in r["hits"] if h["rule_id"] == rx["rule_id"]]
        self.assertTrue(hit, "正则应命中手机号")
        self.assertEqual(hit[0]["span"], "13812345678")

        ph = self.mk(name="投诉整句", operator="phrase", pattern="我要投诉", role="user",
                     dimension="intent", level="review")
        r2 = client.post("/api/guard/draft", json={"question": "我要投诉你们", "draft": DRAFT_OK}).json()
        hit2 = [h for h in r2["hits"] if h["rule_id"] == ph["rule_id"]]
        self.assertTrue(hit2, "整句短语按客户原话命中")
        self.assertEqual(hit2[0]["span"], "我要投诉")
        self.assertEqual(hit2[0]["dimension"], "intent")

        kw = self.mk(name="截图词", operator="contains", pattern="截图|发个链接｜扫码", role="any",
                     dimension="safety", level="review")
        r3 = client.post("/api/guard/draft", json={"question": "能扫码吗", "draft": DRAFT_OK}).json()
        self.assertEqual([h["span"] for h in r3["hits"] if h["rule_id"] == kw["rule_id"]], ["扫码"])

    # 3 校验与 JSON 导入导出（整批校验，全部合法才落库）
    def test_03_validation_export_import(self):
        bad = [
            {"name": "", "pattern": "x"},
            {"name": "n", "pattern": ""},
            {"name": "n", "pattern": "x", "operator": "nope"},
            {"name": "n", "pattern": "(", "operator": "regex"},
            {"name": "n", "pattern": "x", "dimension": "nope"},
            {"name": "n", "pattern": "x", "level": "nope"},
            {"name": "n", "pattern": "x", "role": "nope"},
            {"name": "n", "pattern": "x", "scheme": "nope"},
        ]
        for b in bad:
            self.assertEqual(client.post("/api/rules", json=b).status_code, 400, b)

        self.mk(name="甲", pattern="甲")
        self.mk(name="乙", pattern="乙", scheme="after")
        exp = client.get("/api/rules/export?scheme=cs")
        self.assertEqual(exp.status_code, 200)
        self.assertIn("attachment", exp.headers.get("content-disposition", ""))
        data = exp.json()
        self.assertEqual(data["format"], "evaldesk-custom-rules")
        self.assertEqual(data["count"], 1)
        self.assertEqual(data["rules"][0]["name"], "甲")

        # 同名更新 + 新增
        imp = client.post("/api/rules/import", json={
            "scheme": "cs",
            "rules": [
                {"name": "甲", "pattern": "甲2", "level": "fail"},
                {"name": "丙", "pattern": "丙", "operator": "regex"},
            ]}).json()
        self.assertEqual((imp["added"], imp["updated"]), (1, 1))
        names = {x["name"]: x for x in client.get("/api/rules?scheme=cs").json()["items"]}
        self.assertEqual(names["甲"]["pattern"], "甲2")
        self.assertEqual(names["甲"]["level"], "fail")

        # 整批有一条不合法 → 400 且一条都不写
        before = len(client.get("/api/rules").json()["items"])
        r = client.post("/api/rules/import", json={
            "scheme": "cs", "rules": [{"name": "丁", "pattern": "丁"}, {"name": "戊", "pattern": "(",
                                                                       "operator": "regex"}]})
        self.assertEqual(r.status_code, 400)
        self.assertIn("第 2 条", r.json()["detail"])
        self.assertEqual(len(client.get("/api/rules").json()["items"]), before)
        self.assertEqual(client.post("/api/rules/import", json={"rules": []}).status_code, 400)

    # 4 汇总报表：拦截率 / 待复核率 / Top 规则 / 按模板 / 按渠道 / 筛选
    def test_04_stats_report(self):
        client.post("/api/guard/draft", json={"question": "怎么退款？", "draft": DRAFT_OK,
                                              "channel": "human"})
        client.post("/api/guard/draft", json={"question": "退款什么时候到账？", "draft": DRAFT_TIMEOUT,
                                              "channel": "ai"})
        client.post("/api/guard/draft", json={"question": "退款什么时候到账？", "draft": "钱今天一定到账。",
                                              "channel": "human"})
        s = client.get("/api/guard/stats").json()
        self.assertEqual((s["total"], s["pass"], s["review"], s["fail"]), (3, 1, 1, 1))
        self.assertEqual((s["pass_rate"], s["review_rate"], s["block_rate"]), (33.3, 33.3, 33.3))
        self.assertEqual(s["top_rules"][0]["rule_id"], "R-SAF-02")
        self.assertEqual(s["top_rules"][0]["count"], 2)
        self.assertEqual(len(s["top_rules"]) <= 5, True)
        by_t = {x["template"]: x for x in s["by_template"]}
        self.assertEqual((by_t["cs"]["total"], by_t["cs"]["pass"]), (3, 1))
        by_c = {x["channel"]: x for x in s["by_channel"]}
        self.assertEqual((by_c["human"]["total"], by_c["human"]["pass"]), (2, 1))
        self.assertEqual((by_c["ai"]["total"], by_c["ai"]["fail"]), (1, 1))
        self.assertEqual(by_c["human"]["label"], "人工草稿")
        self.assertEqual(s["channel"], "all")

        s_ai = client.get("/api/guard/stats?channel=ai").json()
        self.assertEqual((s_ai["total"], s_ai["fail"], s_ai["pass_rate"]), (1, 1, 0.0))
        self.assertEqual(s_ai["channel"], "ai")
        self.assertEqual(client.get("/api/guard/stats?template=after").json()["total"], 0)
        self.assertEqual(client.get("/api/guard/stats?days=1").json()["total"], 3)

        # 流水按渠道筛选
        items = client.get("/api/guard/stream?channel=ai").json()["items"]
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["channel"], "ai")
        self.assertEqual(items[0]["channel_cn"], "AI 草稿")

    # 5 渠道落库 + 五维依据：每维给出依据/原文/待复核
    def test_05_channel_and_dim_evidence(self):
        r = client.post("/api/guard/draft", json={"question": "退款什么时候到账？", "draft": DRAFT,
                                                  "channel": "human"}).json()
        self.assertEqual((r["channel"], r["channel_label"]), ("human", "人工草稿"))
        ev = r["dim_evidence"]
        self.assertEqual(set(ev), {"intent", "context", "refusal", "safety", "useful"})
        self.assertEqual((ev["context"]["status"], ev["context"]["text"]), ("na", "单轮样本不评该维度"))
        self.assertEqual(ev["safety"]["status"], "hit")
        self.assertIn("R-SAF-02", ev["safety"]["text"])
        self.assertIn("一定", ev["safety"]["text"])
        self.assertTrue(ev["safety"]["rules"])
        for x in ev["safety"]["rules"]:
            self.assertTrue(x["rule_id"] and x["reason"])
            self.assertIn("span", x)
        for dim, v in ev.items():
            self.assertIn(v["status"], ("hit", "clean", "na"))
            self.assertTrue(v["text"])
        self.assertTrue(all("span" in h for h in r["hits"]), "每条命中都要带原文片段字段")

        r2 = client.post("/api/guard/draft", json={"question": "怎么退款？", "draft": DRAFT_OK,
                                                   "channel": "wechat"}).json()
        self.assertEqual((r2["channel"], r2["channel_label"]), ("unknown", "未标渠道"))
        self.assertEqual(r2["verdict"], "pass")
        self.assertEqual(r2["dim_evidence"]["safety"]["status"], "clean")
        self.assertEqual(r2["dim_evidence"]["safety"]["text"], "未命中该维度红线")

    # 6 对话台透传渠道，结果包未命中维度用五维依据文案
    def test_06_chat_channel_and_pack_evidence(self):
        r = client.post("/api/chat/turn", json={"text": DRAFT, "mode": "draft", "channel": "ai"})
        self.assertEqual(r.status_code, 200, r.text)
        a = r.json()
        pk = [b for b in a["assistant"]["blocks"] if b["type"] == "pack"][0]
        ctx_items = [k for k in pk["key_info"] if k.get("dim") == "context"]
        self.assertTrue(ctx_items)
        self.assertEqual(ctx_items[0]["evidence"], "单轮样本不评该维度")
        items = client.get("/api/guard/stream?channel=ai&limit=1").json()["items"]
        self.assertEqual((items[0]["channel"], items[0]["source"]), ("ai", "chat"))

    # 7 回归评测同样跑自定义规则（方案下启用规则生效）
    def test_07_run_eval_uses_custom_rules(self):
        c = self.mk(name="退款禁止承诺", pattern="保证今天到账", level="fail")
        csv_text = "ext_id,question,context,expected\nV-1,退款多久到账？,,说明时效\n"
        ds = client.post("/api/datasets", json={"name": "v05规则评测", "csv": csv_text}).json()
        v = client.post("/api/datasets/%d/versions" % ds["id"],
                        json={"label": "v1", "csv": "ext_id,answer\nV-1,退款保证今天到账，请耐心等待。\n"}).json()
        run = client.post("/api/runs", json={"dataset_id": ds["id"], "version_id": v["id"],
                                             "mode": "rule", "template": "cs"}).json()
        detail = client.get("/api/runs/%d" % run["run_id"]).json()
        ids = {i["rule_id"] for i in detail["issues"]}
        self.assertIn(c["rule_id"], ids, "回归评测应跑质检方案下的自定义规则")

    # 8 前端接线：导航、版本参数、五维依据 / 状态条 / 渠道 / 规则页 / 报表页
    def test_08_web_wiring(self):
        with open(os.path.join(HERE, "web", "index.html"), encoding="utf-8") as f:
            html = f.read()
        for kw in ("style.css?v=0.5.1", "app.js?v=0.5.1", 'href="#/rules"', 'href="#/report"'):
            self.assertIn(kw, html)
        with open(os.path.join(HERE, "web", "app.js"), encoding="utf-8") as f:
            js = f.read()
        for kw in ("function viewRules", "function viewReport", "rules: viewRules", "report: viewReport",
                   "dimEvHtml", "statusbar", "cChannel", "五维依据", "复制结论", "质检报表"):
            self.assertIn(kw, js, "app.js 缺：%s" % kw)
        self.assertIn("/api/guard/stats", js)
        self.assertIn("/api/rules", js)


if __name__ == "__main__":
    unittest.main(verbosity=2)
