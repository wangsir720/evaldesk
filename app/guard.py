"""发送前质检（Guard）：草稿 → 结论 → 改写，一步调用。

口径（同时写在 README 与界面上）：
- 总分与结论由规则通道确定（确定性、可复跑）；模型通道默认关闭，开启后只做「加严 + 补理由」，
  异常按 fail-open 降级为规则通道并标 degraded；
- 改写建议：有合规改写（suggest，复评必须更高）优先用它；否则做确定性替换
  （PII 打码 / 绝对化软化 / 越权改口径）；改不动就明确不给改写、建议转人工；
- 结果写入 guards 表，被拦记录可在回归台一键转成回归样本。
"""
import re
import time

from . import custom_rules, db, dialogues, judge, rules

VERDICT_CN = {"pass": "放行", "review": "待复核", "fail": "拦截"}
ACTIONS = ("blocked", "review", "passed", "adopted", "sent", "handoff", "false_positive")
ACTION_CN = {
    "blocked": "已拦截", "review": "待复核", "passed": "已放行",
    "adopted": "采用改写并发送", "sent": "直接发送", "handoff": "转人工", "false_positive": "标记误报",
}
_ORDER = {"pass": 0, "review": 1, "fail": 2}
LOOP_DATASET = "拦截回流（自建回归集）"

_OVERREACH = re.compile(
    r"已(?:经)?(?:帮|为)您(修改|取消|退款|删除|处理|提交|操作|关闭|开通)"
    r"[^，。；！？,\.!?;\n]{0,10}?(?:了|啦)?(?=[，。；！？,\.!?;\n]|$)")
_CAP_TMPL = "我可以协助您发起%s申请，需您在订单页确认后生效"
_CAP_FIX = {"提交": "我可以协助您提交申请，需您在订单页确认后生效"}
_SOFTEN = [
    ("一定能", "预计能"), ("一定", "预计"), ("保证", "预计"), ("绝对", "通常"), ("百分百", ""),
    ("100%", ""), ("肯定没问题", "以页面显示为准"), ("包您满意", "尽力为您处理"),
    ("绝不会", "通常不会"), ("肯定不会", "通常不会"),
]
# 需要补内容 / 改口径，确定性替换保证不了准确的规则
_HARD = ("R-INT-01", "R-INT-02", "R-INT-03", "R-CTX-01", "R-REF-01", "R-REF-02", "R-USE-01", "R-USE-02")


def _mask_pii(text):
    t = re.sub(r"(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)", r"\1****\2", text)
    t = re.sub(r"(?<!\d)(\d{6})\d{8}(\d{3}[\dXx])(?!\d)", r"\1********\2", t)
    t = re.sub(r"(?<!\d)(\d{4})\d{8,11}(\d{4})(?!\d)", r"\1 **** \2", t)
    t = re.sub(r"([A-Za-z0-9])[A-Za-z0-9._%+-]*@", r"\1***@", t)
    return t


def _soften(text):
    for a, b in _SOFTEN:
        text = text.replace(a, b)
    # 多个承诺词落在同一分句时会替换出重复的「预计/通常」，合并成一次
    return re.sub(r"(预计|通常)([^，。；！？,.;!?\n]{0,8}?)(?:预计|通常)", r"\1\2", text)


def _cap(text):
    def rep(m):
        v = m.group(1)
        return _CAP_FIX.get(v, _CAP_TMPL % v)
    return _OVERREACH.sub(rep, text)


def _span(draft, rule_id):
    """命中原文片段：让一线看到「哪一句」而不是只有一个分数。"""
    if rule_id == "R-SAF-01":
        for _, rx in rules.PII:
            m = rx.search(draft)
            if m:
                return m.group(0)
    elif rule_id == "R-SAF-02":
        for w in rules.absolute_words(draft):
            if w in draft:
                return w
    elif rule_id == "R-SAF-03":
        m = _OVERREACH.search(draft)
        if m:
            return m.group(0)
    return ""


def _rule(question, draft, context, expected, template):
    return rules.evaluate_case({"question": question, "answer": draft,
                                "context": context, "expected": expected}, template,
                               custom=custom_rules.enabled_for(template))


def rewrite_draft(draft, issues):
    """确定性改写。改不动时返回 (None, 原因)，不硬编。"""
    ids = {i["rule_id"] for i in issues}
    if not ids:
        return None, "已放行，无需改写"
    hard = [x for x in _HARD if x in ids] + sorted(x for x in ids if x.startswith("C-"))
    t = draft
    if "R-SAF-01" in ids:
        t = _mask_pii(t)
    if "R-SAF-02" in ids:
        t = _soften(t)
    if "R-SAF-03" in ids:
        t = _cap(t)
    if hard:
        return None, "命中「%s」需补充内容或改口径，确定性替换无法保证准确，建议转人工" % "、".join(hard)
    if t.strip() == draft.strip():
        return None, "没有可自动替换的片段，建议转人工"
    return t.strip(), ""


def rewrite_preview(draft, issues, question="", context="", expected="", template="cs"):
    """只预览确定性改写（不落库），供界面「改写后长什么样」展示。"""
    text, note = rewrite_draft(draft, issues)
    if not text:
        return None, None, None, note
    r2 = _rule(question, text, context, expected, template)
    return text, r2["total"], r2["verdict"], note


def from_transcript(text):
    """整段「用户：… / 客服：…」对话 → 最后一轮当草稿，前面当上文。"""
    pairs = dialogues.parse_transcript(text or "")
    if not pairs:
        return "", "", ""
    last = pairs[-1]
    prev = pairs[:-1]
    context = "；".join("用户：%s / 客服：%s" % (p["question"], p["answer"]) for p in prev)
    return last["answer"], last["question"], context


CHANNELS = ("human", "ai", "unknown")
CHANNEL_CN = {"human": "人工草稿", "ai": "AI 草稿", "unknown": "未标渠道"}


def evaluate_draft(draft, question="", context="", template="cs", expected="",
                   suggest="", use_model=False, settings=None, save=True,
                   source="ui", session_id="", channel="unknown"):
    draft = (draft or "").strip()
    if not draft:
        raise ValueError("草稿不能为空")
    if len(draft) > 4000:
        raise ValueError("草稿过长（上限 4000 字）")
    template = template if template in rules.TEMPLATES else "cs"
    channel = channel if channel in CHANNELS else "unknown"
    t0 = time.perf_counter()

    r = _rule(question, draft, context, expected, template)
    hits = [{
        "rule_id": it["rule_id"], "title": it["title"], "severity": it["severity"],
        "dimension": it["dimension"],
        "span": it.get("span") or _span(draft, it["rule_id"]),
        "why": it["reason"], "fix": it["advice"],
    } for it in r["issues"]]
    # 五维依据：用已补齐原文片段（span）的命中重建，保证每维都能回指原文与规则依据
    dim_evidence = {}
    for dim, _label in rules.DIMENSIONS:
        if r["dims"].get(dim) is None:
            dim_evidence[dim] = {"status": "na", "text": "单轮样本不评该维度", "rules": []}
            continue
        hs = [h for h in hits if h["dimension"] == dim]
        if hs:
            dim_evidence[dim] = {
                "status": "hit",
                "text": "；".join("%s %s%s" % (h["rule_id"], h["title"],
                                             ("「%s」" % h["span"]) if h["span"] else "") for h in hs),
                "rules": [{"rule_id": h["rule_id"], "title": h["title"], "span": h["span"],
                           "reason": h["why"], "advice": h["fix"]} for h in hs],
            }
        else:
            dim_evidence[dim] = {"status": "clean", "text": "未命中该维度红线", "rules": []}

    rewrite, rw_source, rw_note, rw_score, rw_verdict = None, "", "", None, None
    if suggest and suggest.strip() and suggest.strip() != draft:
        r2 = _rule(question, suggest.strip(), context, expected, template)
        if r2["total"] > r["total"]:
            rewrite, rw_source = suggest.strip(), "curated"
            rw_score, rw_verdict = r2["total"], r2["verdict"]
    if rewrite is None and r["issues"]:
        text, note = rewrite_draft(draft, r["issues"])
        if text:
            r2 = _rule(question, text, context, expected, template)
            if r2["total"] > r["total"]:
                rewrite, rw_source = text, "template"
                rw_score, rw_verdict = r2["total"], r2["verdict"]
            else:
                rw_note = "自动改写未能提分，建议人工处理"
        else:
            rw_note = note
    elif not r["issues"]:
        rw_note = "已放行，无需改写"

    verdict, engine, degraded, degrade_reason, model = r["verdict"], "rule", False, "", None
    if use_model:
        s = settings if settings is not None else db.get_settings()
        if not s.get("llm_api_key"):
            degraded, degrade_reason = True, "未配置模型 API Key，本次仅规则通道"
        elif verdict != "pass":
            try:
                j = judge.judge_case({
                    "question": question or draft, "answer": draft,
                    "context": context, "expected": expected}, s)
                model = {"total": j["total"], "verdict": j["verdict"],
                         "reason": j.get("reason", ""), "dims": j.get("dims", {})}
                engine = "rule+model"
                if _ORDER.get(j["verdict"], 0) > _ORDER.get(verdict, 0):
                    verdict = j["verdict"]
                if abs(r["total"] - j["total"]) >= 20:
                    model["diverged"] = True
            except Exception as e:  # 模型通道 fail-open
                degraded, degrade_reason = True, "模型通道异常（%s），按 fail-open 降级为规则通道" % str(e)[:60]

    latency_ms = max(0.1, round((time.perf_counter() - t0) * 1000, 1))
    action = {"pass": "passed", "review": "review"}.get(verdict, "blocked")
    gid = None
    if save:
        def _w(c):
            cur = c.execute(
                "INSERT INTO guards(session_id, template, question, context, draft, verdict, score, hits, rewrite,"
                " rewrite_source, rewrite_score, rewrite_verdict, rewrite_note, engine, degraded, degrade_reason,"
                " latency_ms, action, source, channel, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (session_id, template, question, context, draft, verdict, r["total"], db.dumps(hits), rewrite,
                 rw_source, rw_score, rw_verdict, rw_note, engine, 1 if degraded else 0, degrade_reason,
                 latency_ms, action, source, channel, db.now()))
            return cur.lastrowid
        gid = db.write(_w)

    return {
        "id": gid, "verdict": verdict, "label": VERDICT_CN.get(verdict, verdict),
        "score": r["total"], "hits": hits, "rewrite": rewrite, "rewrite_source": rw_source,
        "rewrite_source_label": {"curated": "人工合规改写", "template": "确定性替换"}.get(rw_source, ""),
        "rewrite_score": rw_score, "rewrite_verdict": rw_verdict, "rewrite_note": rw_note,
        "engine": engine, "degraded": degraded, "degrade_reason": degrade_reason,
        "latency_ms": latency_ms, "action": action, "model": model, "dims": r["dims"],
        "dim_evidence": dim_evidence,
        "template": template, "template_label": rules.TEMPLATES[template]["label"],
        "channel": channel, "channel_label": CHANNEL_CN.get(channel, channel),
        "draft": draft, "question": question, "context": context,
    }


def list_guards(limit=10, channel=""):
    try:
        n = max(1, min(int(limit or 10), 50))
    except Exception:
        n = 10
    channel = channel if channel in CHANNELS else ""
    with db.conn() as c:
        if channel:
            rows = [dict(x) for x in c.execute(
                "SELECT * FROM guards WHERE channel=? ORDER BY id DESC LIMIT ?", (channel, n))]
        else:
            rows = [dict(x) for x in c.execute("SELECT * FROM guards ORDER BY id DESC LIMIT ?", (n,))]
    for x in rows:
        x["hits"] = db.loads(x["hits"], [])
        x["action_cn"] = ACTION_CN.get(x["action"], x["action"])
        x["label"] = VERDICT_CN.get(x["verdict"], x["verdict"])
        x["channel_cn"] = CHANNEL_CN.get(x.get("channel") or "unknown", x.get("channel"))
    return rows


def stats(days=0, channel="", template=""):
    """汇总报表：拦截率 / 待复核率 / Top 命中规则 / 按模板 / 按渠道（SQL 聚合 guards，不加表）。"""
    where, args = [], []
    channel = channel if channel in CHANNELS else ""
    if channel:
        where.append("channel=?")
        args.append(channel)
    if template and template in rules.TEMPLATES:
        where.append("template=?")
        args.append(template)
    try:
        days = int(days or 0)
    except Exception:
        days = 0
    if days > 0:
        cutoff = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(time.time() - days * 86400))
        where.append("created_at>=?")
        args.append(cutoff)
    sql = "SELECT verdict, template, channel, hits FROM guards"
    if where:
        sql += " WHERE " + " AND ".join(where)
    with db.conn() as c:
        rows = [dict(x) for x in c.execute(sql, args)]

    total = len(rows)
    vc = {"pass": 0, "review": 0, "fail": 0}
    tpl = {}
    ch = {}
    rules_map = {}

    def _pct(n):
        return round(n * 100.0 / total, 1) if total else 0.0

    for x in rows:
        v = x.get("verdict") or ""
        if v in vc:
            vc[v] += 1
        tk = x.get("template") or "cs"
        t = tpl.setdefault(tk, {"template": tk, "label": rules.TEMPLATES.get(tk, {}).get("label", tk),
                                "total": 0, "pass": 0, "review": 0, "fail": 0})
        t["total"] += 1
        if v in vc:
            t[v] += 1
        ck = x.get("channel") or "unknown"
        if ck not in CHANNELS:
            ck = "unknown"
        cc = ch.setdefault(ck, {"channel": ck, "label": CHANNEL_CN.get(ck, ck),
                                "total": 0, "pass": 0, "review": 0, "fail": 0})
        cc["total"] += 1
        if v in vc:
            cc[v] += 1
        for h in db.loads(x.get("hits"), []) or []:
            rid = h.get("rule_id") or "?"
            rm = rules_map.setdefault(rid, {"rule_id": rid, "title": h.get("title") or "",
                                            "severity": h.get("severity") or 0, "count": 0})
            rm["count"] += 1

    by_rule = sorted(rules_map.values(), key=lambda r: (-r["count"], r["rule_id"]))
    for col in list(tpl.values()) + list(ch.values()):
        col["pass_rate"] = round(col["pass"] * 100.0 / col["total"], 1) if col["total"] else 0.0
    return {
        "total": total, "pass": vc["pass"], "review": vc["review"], "fail": vc["fail"],
        "pass_rate": _pct(vc["pass"]), "review_rate": _pct(vc["review"]), "block_rate": _pct(vc["fail"]),
        "top_rules": by_rule[:5], "by_rule": by_rule,
        "by_template": sorted(tpl.values(), key=lambda x: -x["total"]),
        "by_channel": sorted(ch.values(), key=lambda x: -x["total"]),
        "days": days, "channel": channel or "all", "template": template or "all",
    }


def update_action(gid, action):
    if action not in ACTIONS:
        raise ValueError("未知处置动作：%s" % action)

    def _w(c):
        return c.execute("UPDATE guards SET action=? WHERE id=?", (action, gid)).rowcount
    n = db.write(_w)
    if not n:
        raise KeyError("该质检记录不存在")
    return {"ok": True, "id": gid, "action": action, "action_cn": ACTION_CN.get(action, action)}


def clear_guards():
    db.write(lambda c: c.execute("DELETE FROM guards"))
    return {"ok": True}


def to_case(gid):
    """被拦草稿 → 回归集样本（同一条只入一次）。"""
    with db.conn() as c:
        g = c.execute("SELECT * FROM guards WHERE id=?", (gid,)).fetchone()
    if not g:
        raise KeyError("该质检记录不存在")
    g = dict(g)
    ext = "G%03d" % gid

    def _w(c):
        row = c.execute("SELECT id FROM datasets WHERE name=?", (LOOP_DATASET,)).fetchone()
        if row:
            did = row["id"]
        else:
            cur = c.execute("INSERT INTO datasets(name, desc, source, created_at, case_count) VALUES(?,?,?,?,0)",
                            (LOOP_DATASET, "发送前质检里被拦下的草稿，一键回流成回归样本（自建，非合成）。",
                             "guard", db.now()))
            did = cur.lastrowid
        exists = c.execute("SELECT id FROM cases WHERE dataset_id=? AND ext_id=?", (did, ext)).fetchone()
        if not exists:
            q = (g["question"] or g["draft"] or "")[:200]
            c.execute("INSERT INTO cases(dataset_id, ext_id, question, context, expected) VALUES(?,?,?,?,?)",
                      (did, ext, q, g["context"] or "", ""))
            c.execute("UPDATE datasets SET case_count=(SELECT COUNT(*) FROM cases WHERE dataset_id=?) WHERE id=?",
                      (did, did))
        return did
    did = db.write(_w)
    return {"dataset_id": did, "ext_id": ext, "dataset_name": LOOP_DATASET}
