"""EvalDesk · AI 客服回复发送前质检台（FastAPI + SQLite）"""
import csv
import io
import os
import time

from fastapi import Body, FastAPI, HTTPException
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse, Response
from fastapi.staticfiles import StaticFiles

from . import chat, custom_rules, db, dialogues, guard, judge, rules, sample_data, sop_templates

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(HERE, "web")
VERSION = "0.5.1"

app = FastAPI(title="EvalDesk", version=VERSION)
db.init()


# ----------------------------------------------------------------- 工具
def _parse_csv(text):
    text = (text or "").lstrip("\ufeff")
    r = csv.DictReader(io.StringIO(text))
    rows = []
    for row in r:
        rows.append({(k or "").strip(): (v or "").strip() for k, v in row.items()})
    return rows


def _get_dataset(c, did):
    row = c.execute("SELECT * FROM datasets WHERE id=?", (did,)).fetchone()
    if not row:
        raise HTTPException(404, "数据集不存在")
    return dict(row)


def _get_run(c, rid):
    row = c.execute("SELECT * FROM runs WHERE id=?", (rid,)).fetchone()
    if not row:
        raise HTTPException(404, "评测运行不存在")
    return dict(row)


# ----------------------------------------------------------------- 健康检查 / 概览
@app.get("/api/health")
def health():
    return {"ok": True, "service": "evaldesk", "version": VERSION, "time": db.now()}


@app.get("/api/overview")
def overview():
    with db.conn() as c:
        out = {
            "datasets": c.execute("SELECT COUNT(*) n FROM datasets").fetchone()["n"],
            "cases": c.execute("SELECT COUNT(*) n FROM cases").fetchone()["n"],
            "runs": c.execute("SELECT COUNT(*) n FROM runs").fetchone()["n"],
            "decisions": c.execute("SELECT COUNT(*) n FROM decisions").fetchone()["n"],
        }
        out["recent_runs"] = [dict(r) for r in c.execute(
            "SELECT r.id, r.dataset_id, r.version_id, r.mode, r.created_at, r.summary, d.name dataset_name, v.label version_label "
            "FROM runs r JOIN datasets d ON d.id=r.dataset_id JOIN versions v ON v.id=r.version_id "
            "ORDER BY r.id DESC LIMIT 8")]
        for r in out["recent_runs"]:
            r["summary"] = db.loads(r["summary"], {})
    out["llm"] = {"configured": bool(db.get_settings().get("llm_api_key"))}
    return out


# ----------------------------------------------------------------- 数据集
@app.post("/api/datasets")
def create_dataset(payload: dict = Body(...)):
    """支持两种入参：{name, desc, rows:[...]} 或 {name, desc, csv:"ext_id,question,..."}"""
    name = (payload.get("name") or "").strip()
    if not name:
        raise HTTPException(400, "数据集名称不能为空")
    rows = payload.get("rows")
    if rows is None and payload.get("csv"):
        rows = _parse_csv(payload["csv"])
    rows = rows or []
    clean, seen = [], set()
    for i, r in enumerate(rows, 1):
        q = (r.get("question") or "").strip()
        if not q:
            continue
        ext = (r.get("ext_id") or ("Q-%03d" % i)).strip()
        if ext in seen:
            ext = "%s-%d" % (ext, i)
        seen.add(ext)
        clean.append((ext, q, (r.get("context") or "").strip(), (r.get("expected") or "").strip()))
    if not clean:
        raise HTTPException(400, "没有解析到有效问题行（需要 question 列）")

    def _w(c):
        cur = c.execute("INSERT INTO datasets(name, desc, source, created_at, case_count) VALUES(?,?,?,?,?)",
                        (name, payload.get("desc", ""), payload.get("source", "upload"), db.now(), len(clean)))
        did = cur.lastrowid
        c.executemany("INSERT INTO cases(dataset_id, ext_id, question, context, expected) VALUES(?,?,?,?,?)",
                      [(did, e, q, cx, ex) for e, q, cx, ex in clean])
        return did

    did = db.write(_w)
    return {"id": did, "case_count": len(clean)}


@app.get("/api/datasets")
def list_datasets():
    with db.conn() as c:
        rows = [dict(r) for r in c.execute(
            "SELECT d.*, (SELECT COUNT(*) FROM versions v WHERE v.dataset_id=d.id) version_count FROM datasets d ORDER BY d.id DESC")]
    return rows


@app.get("/api/datasets/{did}")
def dataset_detail(did: int):
    with db.conn() as c:
        d = _get_dataset(c, did)
        d["cases"] = [dict(r) for r in c.execute(
            "SELECT ext_id, question, context, expected FROM cases WHERE dataset_id=? ORDER BY id", (did,))]
        d["versions"] = [dict(r) for r in c.execute(
            "SELECT * FROM versions WHERE dataset_id=? ORDER BY id DESC", (did,))]
    return d


@app.delete("/api/datasets/{did}")
def delete_dataset(did: int):
    def _w(c):
        c.execute("DELETE FROM runs WHERE dataset_id=?", (did,))
        c.execute("DELETE FROM datasets WHERE id=?", (did,))
    db.write(_w)
    return {"ok": True}


# ----------------------------------------------------------------- 回答版本
@app.post("/api/datasets/{did}/versions")
def add_version(did: int, payload: dict = Body(...)):
    label = (payload.get("label") or "").strip()
    if not label:
        raise HTTPException(400, "版本名不能为空（例如 v1-baseline）")
    rows = payload.get("rows")
    if rows is None and payload.get("csv"):
        rows = _parse_csv(payload["csv"])
    rows = rows or []
    clean = []
    seen = set()
    for r in rows:
        a = (r.get("answer") or "").strip()
        ext = (r.get("ext_id") or "").strip()
        if not ext or not a:
            continue
        if ext in seen:
            continue
        seen.add(ext)
        clean.append((ext, a))
    if not clean:
        raise HTTPException(400, "没有解析到有效回答行（需要 ext_id 与 answer 两列）")

    with db.conn() as c:
        _get_dataset(c, did)
        n_cases = c.execute("SELECT COUNT(*) n FROM cases WHERE dataset_id=?", (did,)).fetchone()["n"]
    matched = 0
    with db.conn() as c:
        ext_set = {r["ext_id"] for r in c.execute("SELECT ext_id FROM cases WHERE dataset_id=?", (did,))}
    matched = len(ext_set & seen)

    def _w(c):
        cur = c.execute("INSERT INTO versions(dataset_id, label, note, created_at, answer_count) VALUES(?,?,?,?,?)",
                        (did, label, payload.get("note", ""), db.now(), len(clean)))
        vid = cur.lastrowid
        c.executemany("INSERT INTO answers(version_id, ext_id, answer) VALUES(?,?,?)",
                      [(vid, e, a) for e, a in clean])
        return vid

    vid = db.write(_w)
    return {"id": vid, "answers": len(clean), "matched_cases": matched, "cases": n_cases}


# ----------------------------------------------------------------- 评测运行
def _run_eval(did, vid, mode, template):
    with db.conn() as c:
        _get_dataset(c, did)
        v = c.execute("SELECT * FROM versions WHERE id=? AND dataset_id=?", (vid, did)).fetchone()
        if not v:
            raise HTTPException(404, "该数据集下没有这个回答版本")
        cases = [dict(r) for r in c.execute(
            "SELECT ext_id, question, context, expected FROM cases WHERE dataset_id=? ORDER BY id", (did,))]
        ans = {r["ext_id"]: r["answer"] for r in c.execute(
            "SELECT ext_id, answer FROM answers WHERE version_id=?", (vid,))}
    if not ans:
        raise HTTPException(400, "该回答版本没有答案")

    settings = db.get_settings()
    if template not in rules.TEMPLATES:
        template = settings.get("rule_template") or "cs"
    use_model = mode in ("model", "both")
    degraded, degrade_reason = False, ""
    if use_model and not settings.get("llm_api_key"):
        use_model = False
        degraded, degrade_reason = True, "未配置模型 API Key，已降级为规则通道"

    tpl = rules.TEMPLATES.get(template, rules.TEMPLATES["cs"])
    custom = custom_rules.enabled_for(template)
    max_model = int(settings.get("llm_max_cases") or 200)
    results = []
    tokens_in = tokens_out = 0
    lat = []
    model_used = 0
    for i, cs in enumerate(cases):
        if cs["ext_id"] not in ans:
            continue
        case = {"question": cs["question"], "answer": ans[cs["ext_id"]],
                "context": cs["context"], "expected": cs["expected"]}
        r = rules.evaluate_case(case, template, custom=custom)
        row = {"ext_id": cs["ext_id"], "question": cs["question"], "answer": case["answer"],
               "context": cs["context"], "scores": r["dims"], "total": r["total"],
               "verdict": r["verdict"], "issues": r["issues"], "judge": None,
               "latency_ms": 0, "tokens": 0}
        if use_model:
            if i >= max_model:
                degraded, degrade_reason = True, "超出单次评测模型调用上限 %d 条，其余样本仅走规则通道" % max_model
            else:
                try:
                    j = judge.judge_case(case, settings)
                    row["judge"] = {"dims": j["dims"], "total": j["total"], "verdict": j["verdict"],
                                    "reason": j["reason"], "flags": j["flags"]}
                    row["latency_ms"] = j["latency_ms"]
                    row["tokens"] = j["tokens"]
                    tokens_in += j["tokens_in"]
                    tokens_out += j["tokens_out"]
                    lat.append(j["latency_ms"])
                    model_used += 1
                    if mode == "model":
                        row["scores"], row["total"], row["verdict"] = j["dims"], j["total"], j["verdict"]
                    elif mode == "both":
                        # 双通道合并：维度取两者平均（一方为空则取另一方）
                        merged = {}
                        for k, _ in rules.DIMENSIONS:
                            a, b = r["dims"].get(k), j["dims"].get(k)
                            merged[k] = None if (a is None and b is None) else round(
                                (a + b) / 2 if (a is not None and b is not None) else (a if a is not None else b), 1)
                        row["scores"] = merged
                        row["total"] = round((r["total"] + j["total"]) / 2, 1)
                        # 双通道分歧 >= 20 分交人工复核
                        if abs(r["total"] - j["total"]) >= 20:
                            row["verdict"] = "review"
                            row["judge"]["reason"] = (j["reason"] + "（规则通道 %s vs 模型通道 %s，分歧交人工）" % (r["total"], j["total"]))[:200]
                        else:
                            row["verdict"] = "fail" if ("fail" in (r["verdict"], j["verdict"])) else (
                                "review" if "review" in (r["verdict"], j["verdict"]) else "pass")
                except judge.JudgeError as e:
                    degraded, degrade_reason = True, "模型通道异常（%s），该条仅走规则通道" % str(e)[:60]
        results.append(row)

    if not results:
        raise HTTPException(400, "该版本的回答与问题集没有匹配的 ext_id")

    issues = rules.aggregate_issues([{"ext_id": r["ext_id"], "issues": r["issues"]} for r in results])
    n = len(results)
    n_pass = sum(1 for r in results if r["verdict"] == "pass")
    n_rev = sum(1 for r in results if r["verdict"] == "review")
    n_fail = sum(1 for r in results if r["verdict"] == "fail")
    dims_avg = {}
    for k, _ in rules.DIMENSIONS:
        vals = [r["scores"].get(k) for r in results if r["scores"].get(k) is not None]
        dims_avg[k] = round(sum(vals) / len(vals), 2) if vals else None
    summary = {
        "cases": n, "pass": n_pass, "review": n_rev, "fail": n_fail,
        "pass_rate": round(n_pass / n * 100, 1),
        "avg_total": round(sum(r["total"] for r in results) / n, 1),
        "dims_avg": dims_avg, "mode": mode, "template": template,
        "template_label": tpl["label"], "degraded": degraded, "degrade_reason": degrade_reason,
        "model_calls": model_used, "issues": len(issues),
    }
    cost = {
        "tokens_in": tokens_in, "tokens_out": tokens_out, "model_calls": model_used,
        "avg_latency_ms": int(sum(lat) / len(lat)) if lat else 0,
        "cost_estimate": judge.estimate_cost(tokens_in, tokens_out, settings),
        "currency": "CNY", "note": "按设置里的单价估算，非实际账单",
    }

    def _w(c):
        cur = c.execute("INSERT INTO runs(dataset_id, version_id, mode, status, created_at, finished_at, summary, cost) "
                        "VALUES(?,?,?,?,?,?,?,?)",
                        (did, vid, mode, "done", db.now(), db.now(), db.dumps(summary), db.dumps(cost)))
        rid = cur.lastrowid
        c.executemany(
            "INSERT INTO results(run_id, ext_id, question, answer, context, scores, total, verdict, issues, judge, latency_ms, tokens) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            [(rid, r["ext_id"], r["question"], r["answer"], r["context"], db.dumps(r["scores"]), r["total"],
              r["verdict"], db.dumps(r["issues"]), db.dumps(r["judge"]) if r["judge"] else None,
              r["latency_ms"], r["tokens"]) for r in results])
        c.executemany(
            "INSERT INTO issues(run_id, rule_id, dimension, title, severity, count, priority, examples, advice) "
            "VALUES(?,?,?,?,?,?,?,?,?)",
            [(rid, it["rule_id"], it["dimension"], it["title"], it["severity"], it["count"], it["priority"],
              db.dumps(it["examples"]), it["advice"]) for it in issues])
        return rid

    rid = db.write(_w)
    return {"run_id": rid, "summary": summary, "cost": cost}


@app.post("/api/runs")
def create_run(payload: dict = Body(...)):
    try:
        did = int(payload.get("dataset_id"))
        vid = int(payload.get("version_id"))
    except Exception:
        raise HTTPException(400, "缺少 dataset_id / version_id")
    mode = payload.get("mode") or "rule"
    if mode not in ("rule", "model", "both"):
        raise HTTPException(400, "mode 只能是 rule / model / both")
    template = payload.get("template") or db.get_settings().get("rule_template") or "cs"
    return _run_eval(did, vid, mode, template)


@app.get("/api/runs")
def list_runs(dataset_id: int = None):
    with db.conn() as c:
        sql = ("SELECT r.id, r.dataset_id, r.version_id, r.mode, r.created_at, r.summary, r.cost, "
               "d.name dataset_name, v.label version_label FROM runs r "
               "JOIN datasets d ON d.id=r.dataset_id JOIN versions v ON v.id=r.version_id ")
        args = ()
        if dataset_id:
            sql += "WHERE r.dataset_id=? "
            args = (dataset_id,)
        sql += "ORDER BY r.id DESC"
        rows = [dict(r) for r in c.execute(sql, args)]
    for r in rows:
        r["summary"] = db.loads(r["summary"], {})
        r["cost"] = db.loads(r["cost"], {})
    return rows


@app.get("/api/runs/{rid}")
def run_detail(rid: int):
    with db.conn() as c:
        r = _get_run(c, rid)
        r["summary"] = db.loads(r["summary"], {})
        r["cost"] = db.loads(r["cost"], {})
        ds = c.execute("SELECT name FROM datasets WHERE id=?", (r["dataset_id"],)).fetchone()
        vr = c.execute("SELECT label FROM versions WHERE id=?", (r["version_id"],)).fetchone()
        r["dataset_name"] = ds["name"] if ds else ""
        r["version_label"] = vr["label"] if vr else ""
        r["issues"] = [dict(x) for x in c.execute("SELECT * FROM issues WHERE run_id=? ORDER BY priority DESC", (rid,))]
        for it in r["issues"]:
            it["examples"] = db.loads(it["examples"], [])
        r["results"] = []
        for x in c.execute("SELECT ext_id, question, answer, context, scores, total, verdict, issues, judge, latency_ms, tokens "
                           "FROM results WHERE run_id=? ORDER BY id", (rid,)):
            d = dict(x)
            d["scores"] = db.loads(d["scores"], {})
            d["issues"] = db.loads(d["issues"], [])
            d["judge"] = db.loads(d["judge"], None)
            r["results"].append(d)
    return r


def _csv_response(text, filename):
    data = ("\ufeff" + text).encode("utf-8")
    return Response(content=data, media_type="text/csv; charset=utf-8",
                    headers={"Content-Disposition": "attachment; filename=%s" % filename})


@app.get("/api/runs/{rid}/export")
def export_run(rid: int, fmt: str = "csv"):
    d = run_detail(rid)
    s = d["summary"]
    if fmt == "json":
        return JSONResponse(d)
    if fmt == "md":
        lines = ["# 评测报告 · 运行 #%d" % rid, "",
                 "- 数据集：%s" % d["dataset_name"], "- 回答版本：%s" % d["version_label"],
                 "- 评测模式：%s（%s）" % (d["mode"], s.get("template_label", "")),
                 "- 时间：%s" % d["created_at"], "",
                 "## 汇总", "",
                 "| 样本 | 通过 | 待复核 | 失败 | 通过率 | 平均分 |", "|---|---|---|---|---|---|",
                 "| %d | %d | %d | %d | %s%% | %s |" % (s["cases"], s["pass"], s["review"], s["fail"], s["pass_rate"], s["avg_total"]),
                 "", "## 五维度均分", ""]
        for k, lab in rules.DIMENSIONS:
            v = s["dims_avg"].get(k)
            lines.append("- %s：%s" % (lab, "不适用（单轮）" if v is None else v))
        lines += ["", "## 问题清单（按优先级）", "", "| 优先级 | 规则 | 维度 | 问题 | 命中 | 建议 |", "|---|---|---|---|---|---|"]
        for it in d["issues"]:
            lines.append("| %d | %s | %s | %s | %d | %s |" % (
                it["priority"], it["rule_id"], rules.DIM_LABEL.get(it["dimension"], it["dimension"]),
                it["title"], it["count"], it["advice"]))
        if s.get("degraded"):
            lines += ["", "> 降级说明：%s" % s.get("degrade_reason", "")]
        lines += ["", "> 口径：规则通道只判断可机检的形式与红线，规则通过率不等于语义准确率；样本为合成数据时，结论不代表生产分布。"]
        return PlainTextResponse("\n".join(lines), media_type="text/markdown; charset=utf-8",
                                 headers={"Content-Disposition": "attachment; filename=report-run%d.md" % rid})
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["ext_id", "question", "answer", "total", "verdict"] + [k for k, _ in rules.DIMENSIONS] + ["issues", "judge_reason", "latency_ms", "tokens"])
    for r in d["results"]:
        w.writerow([r["ext_id"], r["question"], r["answer"], r["total"], r["verdict"]]
                   + [r["scores"].get(k) for k, _ in rules.DIMENSIONS]
                   + [" / ".join("%s:%s" % (i["rule_id"], i["title"]) for i in r["issues"]),
                      (r["judge"] or {}).get("reason", ""), r["latency_ms"], r["tokens"]])
    return _csv_response(buf.getvalue(), "results-run%d.csv" % rid)


# ----------------------------------------------------------------- 版本对比（回归）
@app.get("/api/compare")
def compare(baseline: int, candidate: int):
    a = run_detail(baseline)
    b = run_detail(candidate)
    if a["dataset_id"] != b["dataset_id"]:
        raise HTTPException(400, "两次运行必须基于同一个数据集")
    am = {r["ext_id"]: r for r in a["results"]}
    bm = {r["ext_id"]: r for r in b["results"]}
    rows = []
    for ext in sorted(set(am) | set(bm)):
        x, y = am.get(ext), bm.get(ext)
        if x and y:
            delta = round(y["total"] - x["total"], 1)
            if delta >= 5:
                label = "改善"
            elif delta <= -5:
                label = "回退"
            else:
                label = "持平"
            rows.append({"ext_id": ext, "baseline": x["total"], "candidate": y["total"], "delta": delta,
                         "label": label, "baseline_verdict": x["verdict"], "candidate_verdict": y["verdict"],
                         "baseline_issues": [i["rule_id"] for i in x["issues"]],
                         "candidate_issues": [i["rule_id"] for i in y["issues"]]})
        elif y:
            rows.append({"ext_id": ext, "baseline": None, "candidate": y["total"], "delta": None, "label": "新增",
                         "baseline_verdict": None, "candidate_verdict": y["verdict"],
                         "baseline_issues": [], "candidate_issues": [i["rule_id"] for i in y["issues"]]})
        else:
            rows.append({"ext_id": ext, "baseline": x["total"], "candidate": None, "delta": None, "label": "缺失",
                         "baseline_verdict": x["verdict"], "candidate_verdict": None,
                         "baseline_issues": [i["rule_id"] for i in x["issues"]], "candidate_issues": []})
    cnt = {"改善": 0, "回退": 0, "持平": 0, "新增": 0, "缺失": 0}
    for r in rows:
        cnt[r["label"]] = cnt.get(r["label"], 0) + 1
    dims_delta = {}
    for k, _ in rules.DIMENSIONS:
        va = a["summary"]["dims_avg"].get(k)
        vb = b["summary"]["dims_avg"].get(k)
        dims_delta[k] = None if (va is None or vb is None) else round(vb - va, 2)
    regressions = [r for r in rows if r["label"] == "回退"]
    if cnt["回退"] > cnt["改善"]:
        suggestion = "不建议发布"
        reason = "回退 %d 条多于改善 %d 条" % (cnt["回退"], cnt["改善"])
    elif cnt["回退"] > 0:
        suggestion = "可交人工确认（有回退）"
        reason = "改善 %d 条、回退 %d 条，回退需逐条看" % (cnt["改善"], cnt["回退"])
    else:
        suggestion = "可交人工确认"
        reason = "无回退，改善 %d 条" % cnt["改善"]
    return {
        "baseline": {"id": baseline, "version": a["version_label"], "summary": a["summary"]},
        "candidate": {"id": candidate, "version": b["version_label"], "summary": b["summary"]},
        "counts": cnt, "dims_delta": dims_delta, "rows": rows,
        "regressions": regressions, "suggestion": suggestion, "reason": reason,
    }


# ----------------------------------------------------------------- 人工决策
@app.post("/api/decisions")
def add_decision(payload: dict = Body(...)):
    verdict = payload.get("verdict")
    if verdict not in ("accept", "iterate", "reject"):
        raise HTTPException(400, "verdict 只能是 accept / iterate / reject")
    def _w(c):
        cur = c.execute("INSERT INTO decisions(dataset_id, baseline_run, candidate_run, verdict, note, created_at) VALUES(?,?,?,?,?,?)",
                        (payload.get("dataset_id"), payload.get("baseline_run"), payload.get("candidate_run"),
                         verdict, payload.get("note", ""), db.now()))
        return cur.lastrowid
    did = db.write(_w)
    return {"id": did, "ok": True}


@app.get("/api/decisions")
def list_decisions():
    with db.conn() as c:
        rows = [dict(r) for r in c.execute(
            "SELECT dc.*, d.name dataset_name FROM decisions dc LEFT JOIN datasets d ON d.id=dc.dataset_id ORDER BY dc.id DESC LIMIT 50")]
    return rows


# ----------------------------------------------------------------- 设置
@app.get("/api/settings")
def get_settings():
    s = db.get_settings()
    s["llm_api_key"] = ("****" + s["llm_api_key"][-4:]) if s.get("llm_api_key") else ""
    s["key_set"] = bool(db.get_settings().get("llm_api_key"))
    return s


@app.post("/api/settings")
def post_settings(payload: dict = Body(...)):
    kv = {}
    for k, v in payload.items():
        if k == "llm_api_key" and (not v or str(v).startswith("****")):
            continue
        kv[k] = v
    db.set_settings(kv)
    return {"ok": True}


# ----------------------------------------------------------------- 示例数据
@app.post("/api/demo/seed")
def seed_demo():
    cases, v1, v2 = sample_data.build_sample()

    def _w(c):
        cur = c.execute("INSERT INTO datasets(name, desc, source, created_at, case_count) VALUES(?,?,?,?,?)",
                        ("NovaMart 客服会话（示例 · 合成）",
                         "60 条合成的电商客服问答，v1 注入约 40% 典型缺陷，v2 修掉大部分并故意保留 2 处回退用于演示回归检查。",
                         "sample", db.now(), len(cases)))
        did = cur.lastrowid
        c.executemany("INSERT INTO cases(dataset_id, ext_id, question, context, expected) VALUES(?,?,?,?,?)",
                      [(did, x["ext_id"], x["question"], x["context"], x["expected"]) for x in cases])
        for label, rows, note in (("v1-baseline", v1, "上线前基线版本"),
                                  ("v2-candidate", v2, "修改 Prompt 后的候选版本")):
            vcur = c.execute("INSERT INTO versions(dataset_id, label, note, created_at, answer_count) VALUES(?,?,?,?,?)",
                             (did, label, note, db.now(), len(rows)))
            c.executemany("INSERT INTO answers(version_id, ext_id, answer) VALUES(?,?,?)",
                          [(vcur.lastrowid, r["ext_id"], r["answer"]) for r in rows])
        return did

    did = db.write(_w)
    return {"dataset_id": did, "cases": len(cases), "versions": ["v1-baseline", "v2-candidate"]}


# ----------------------------------------------------------------- 示例对话 / 贴文本判分
@app.get("/api/demo/dialogues")
def demo_dialogues():
    return dialogues.dialogues_payload()


@app.post("/api/judge/text")
def judge_text(payload: dict = Body(...)):
    text = (payload or {}).get("transcript") or ""
    template = (payload or {}).get("template") or "cs"
    if len(text) > 20000:
        raise HTTPException(400, "文本过长，请控制在 2 万字符内")
    return dialogues.judge_transcript(text, template)


# ----------------------------------------------------------------- 发送前质检（v0.3）
def _guard_eval(payload, source="ui"):
    payload = payload or {}
    draft = (payload.get("draft") or "").strip()
    question = (payload.get("question") or "").strip()
    context = (payload.get("context") or "").strip()
    text = (payload.get("text") or "").strip()
    if not draft and text:
        draft, q2, c2 = guard.from_transcript(text)
        question = question or q2
        context = context or c2
    try:
        return guard.evaluate_draft(
            draft, question=question, context=context,
            template=payload.get("template") or db.get_settings().get("rule_template") or "cs",
            expected=payload.get("expected") or "", suggest=payload.get("suggest") or "",
            use_model=bool(payload.get("use_model")), save=True, source=source,
            session_id=payload.get("session_id") or "",
            channel=payload.get("channel") or "unknown")
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.post("/api/guard/draft")
def guard_draft(payload: dict = Body(...)):
    return _guard_eval(payload, payload.get("source") or "ui")


@app.post("/api/guard/accept")
def guard_accept(payload: dict = Body(...)):
    try:
        gid = int(payload.get("id"))
    except Exception:
        raise HTTPException(400, "缺少 id")
    try:
        return guard.update_action(gid, (payload.get("action") or "").strip())
    except ValueError as e:
        raise HTTPException(400, str(e))
    except KeyError as e:
        raise HTTPException(404, str(e).strip("'\""))


@app.get("/api/guard/stream")
def guard_stream(limit: int = 10, channel: str = ""):
    return {"items": guard.list_guards(limit, channel=channel)}


@app.get("/api/guard/stats")
def guard_stats(days: int = 0, channel: str = "", template: str = ""):
    """汇总报表：拦截率 / 待复核率 / Top 命中规则 / 按模板 / 按渠道。"""
    return guard.stats(days=days, channel=channel, template=template)


# ----------------------------------------------------------------- 自定义规则（质检方案）
@app.get("/api/rules")
def rules_list(scheme: str = ""):
    return {"items": custom_rules.list_rules(scheme),
            "schemes": custom_rules.scheme_stats(),
            "operators": [{"key": k, "label": v} for k, v in custom_rules.OPERATORS.items()],
            "roles": [{"key": k, "label": v} for k, v in custom_rules.ROLES.items()],
            "levels": [{"key": k, "label": v} for k, v in custom_rules.LEVELS.items()],
            "dimensions": [{"key": k, "label": v} for k, v in rules.DIMENSIONS]}


@app.post("/api/rules")
def rules_create(payload: dict = Body(...)):
    try:
        return custom_rules.create_rule(payload)
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.get("/api/rules/export")
def rules_export(scheme: str = ""):
    data = custom_rules.export_rules(scheme)
    body = db.dumps(data)
    fn = "evaldesk-rules-%s.json" % (scheme or "all")
    return Response(content=body, media_type="application/json; charset=utf-8",
                    headers={"Content-Disposition": 'attachment; filename="%s"' % fn})


@app.post("/api/rules/import")
def rules_import(payload: dict = Body(...)):
    try:
        return custom_rules.import_rules(payload)
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.put("/api/rules/{rid}")
def rules_update(rid: int, payload: dict = Body(...)):
    try:
        return custom_rules.update_rule(rid, payload)
    except ValueError as e:
        raise HTTPException(400, str(e))
    except KeyError as e:
        raise HTTPException(404, str(e).strip("'\""))


@app.delete("/api/rules/{rid}")
def rules_delete(rid: int):
    try:
        return custom_rules.delete_rule(rid)
    except KeyError as e:
        raise HTTPException(404, str(e).strip("'\""))


@app.post("/api/rules/clear")
def rules_clear():
    return custom_rules.clear_rules()


@app.post("/api/guard/to_case")
def guard_to_case(payload: dict = Body(...)):
    try:
        gid = int(payload.get("id"))
    except Exception:
        raise HTTPException(400, "缺少 id")
    try:
        return guard.to_case(gid)
    except KeyError as e:
        raise HTTPException(404, str(e).strip("'\""))


@app.post("/api/guard/clear")
def guard_clear():
    return guard.clear_guards()


# ----------------------------------------------------------------- 回归台：示例一键对比
@app.post("/api/bench/demo")
def bench_demo():
    with db.conn() as c:
        row = c.execute("SELECT id FROM datasets WHERE source='sample' ORDER BY id DESC LIMIT 1").fetchone()
    did = row["id"] if row else seed_demo()["dataset_id"]
    d = dataset_detail(did)
    v1 = [v["id"] for v in d["versions"] if v["label"] == "v1-baseline"]
    v2 = [v["id"] for v in d["versions"] if v["label"] == "v2-candidate"]
    if not v1 or not v2:
        raise HTTPException(400, "示例数据集缺少 v1-baseline / v2-candidate 两个版本")
    r1 = _run_eval(did, v1[0], "rule", "cs")
    r2 = _run_eval(did, v2[0], "rule", "cs")
    return {"dataset_id": did, "baseline_run": r1["run_id"], "candidate_run": r2["run_id"],
            "compare": compare(r1["run_id"], r2["run_id"])}


# ----------------------------------------------------------------- OpenAI 兼容检查模式
def _text_of(m):
    c = (m or {}).get("content")
    if isinstance(c, list):
        return "".join(p.get("text", "") for p in c if isinstance(p, dict)).strip()
    return (c or "").strip()


@app.get("/v1/models")
def v1_models():
    return {"object": "list", "data": [{"id": "evaldesk-guard", "object": "model", "owned_by": "evaldesk"}]}


@app.post("/v1/chat/completions")
def v1_chat_completions(payload: dict = Body(...)):
    """OpenAI 兼容「检查模式」：最后一条 assistant 消息当草稿（或用 draft 字段），返回 guard 结论。"""
    msgs = payload.get("messages") or []
    draft = (payload.get("draft") or "").strip()
    draft_idx = None
    for i, m in enumerate(msgs):
        if (m or {}).get("role") == "assistant":
            draft_idx = i
    if not draft and draft_idx is not None:
        draft = _text_of(msgs[draft_idx])
    hist = msgs[:draft_idx] if draft_idx is not None else msgs
    question, ctx_parts = "", []
    for m in hist:
        role = (m or {}).get("role")
        t = _text_of(m or {})
        if not t:
            continue
        if role == "user":
            question = t
            ctx_parts.append("用户：" + t)
        elif role == "assistant":
            ctx_parts.append("客服：" + t)
    parts = list(ctx_parts)
    if parts and parts[-1].startswith("用户：") and question:
        parts = parts[:-1]
    context = "；".join(parts[-4:])
    try:
        r = guard.evaluate_draft(
            draft, question=question, context=context,
            template=payload.get("template") or "cs", expected="",
            use_model=bool(payload.get("use_model")), save=True, source="openai",
            session_id=str(payload.get("user") or ""))
    except ValueError as e:
        raise HTTPException(400, str(e))
    act = "pass" if r["verdict"] == "pass" else ("rewrite" if r["rewrite"] else "handoff")
    content = r["rewrite"] if (r["verdict"] != "pass" and r["rewrite"]) else draft
    return {
        "id": "guard-%s" % r["id"], "object": "chat.completion", "created": int(time.time()),
        "model": payload.get("model") or "evaldesk-guard",
        "choices": [{"index": 0, "message": {"role": "assistant", "content": content},
                     "finish_reason": "stop"}],
        "usage": {"prompt_tokens": len(draft), "completion_tokens": len(content),
                  "total_tokens": len(draft) + len(content)},
        "evaldesk": {"id": r["id"], "verdict": r["verdict"], "label": r["label"], "score": r["score"],
                     "hits": r["hits"], "rewrite": r["rewrite"], "engine": r["engine"],
                     "latency_ms": r["latency_ms"], "action": act},
    }


# ----------------------------------------------------------------- 对话式质检台（v0.4）
@app.get("/api/chat/scenarios")
def chat_scenarios():
    return {"items": sop_templates.list_scenarios()}


@app.get("/api/chats")
def chat_list(limit: int = 20):
    return {"items": chat.list_chats(limit)}


@app.post("/api/chat/new")
def chat_new(payload: dict = Body(default=None)):
    payload = payload or {}
    template = payload.get("template") or db.get_settings().get("rule_template") or "cs"
    cid = chat.new_chat(template=template)
    return {"chat_id": cid}


@app.get("/api/chat/{cid}")
def chat_detail(cid: int):
    try:
        return chat.chat_detail(cid)
    except KeyError as e:
        raise HTTPException(404, str(e).strip("'\""))


@app.post("/api/chat/turn")
def chat_turn(payload: dict = Body(...)):
    payload = payload or {}
    try:
        return chat.turn(chat_id=payload.get("chat_id"), text=payload.get("text") or "",
                         mode=payload.get("mode") or "auto",
                         use_model=bool(payload.get("use_model")),
                         channel=payload.get("channel") or "unknown")
    except ValueError as e:
        raise HTTPException(400, str(e))
    except KeyError as e:
        raise HTTPException(404, str(e).strip("'\""))


@app.get("/api/chat/{cid}/export")
def chat_export(cid: int, fmt: str = "md"):
    try:
        text = chat.export_text(cid)
    except KeyError as e:
        raise HTTPException(404, str(e).strip("'\""))
    media = "text/markdown; charset=utf-8" if fmt == "md" else "text/plain; charset=utf-8"
    return PlainTextResponse(text, media_type=media,
                             headers={"Content-Disposition": "attachment; filename=evaldesk-chat-%d.%s" % (cid, "md" if fmt == "md" else "txt")})


@app.post("/api/chat/clear")
def chat_clear_all():
    return chat.clear_chats()


# ----------------------------------------------------------------- 静态站点
if os.path.isdir(WEB):
    app.mount("/", StaticFiles(directory=WEB, html=True), name="web")
