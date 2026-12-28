"""对话式质检台：一句话进 → 结果包 + 判定；之后每一轮都是确定性意图路由的追问。

- 首轮按内容自动分三种：客户原话（只出结果包，不评分）/ 客服草稿（判定 + 改写 + 结果包）/
  整段会话（拆出最后一句客户问题与客服回答再判）；
- 追问意图（全部确定性，零 Key）：explain / restyle / alt / augment / next / help / feedback / fallback；
- 状态存 chats + chat_msgs 两张表，刷新后仍可回放。
"""
import re
import time

from . import db, guard, pack, sop_templates, validate

# 客服口吻标记（粗判：出现这些词更可能是要发的草稿，而不是客户原话）
_DRAFT_MARK = validate.DRAFT_MARK

_HELP_TEXT = ("我能做三件事：① 贴一句客户原话 → 出结果包（标题 / 关键词 / 关键信息 / 方案 / Q&A / 标签）；"
              "② 贴一条要发的客服草稿 → 判断能不能发、为什么、怎么改；③ 追问：「为什么扣分」「再温和一点」「还有别的方案吗」「怎么处理」。"
              "只受理客服会话：客户的问题或客服草稿；无关的话会先被输入校验挡下。默认走本地规则通道，零 Key。")


def _is_transcript(text):
    return bool(re.search(r"用户[：:]", text) and re.search(r"客服[：:]", text))


def _classify(text, mode="auto"):
    if mode in ("question", "draft", "transcript"):
        return mode
    if _is_transcript(text):
        return "transcript"
    if _DRAFT_MARK.search(text):
        return "draft"
    return "question"


# ----------------------------------------------------------------- 存储
def _new_chat(text, template="cs"):
    def _w(c):
        cur = c.execute(
            "INSERT INTO chats(title, mode, template, scenario, created_at, updated_at) VALUES(?,?,?,?,?,?)",
            ((text or "")[:18], "auto", template, "", db.now(), db.now()))
        return cur.lastrowid
    return db.write(_w)


def _get_chat(cid):
    with db.conn() as c:
        r = c.execute("SELECT * FROM chats WHERE id=?", (cid,)).fetchone()
    return dict(r) if r else None


def new_chat(template="cs"):
    """新建空会话（前端「新对话」用），返回 chat_id。"""
    return _new_chat("", template=template or "cs")


def _save_msg(cid, role, kind, text, payload=None):
    def _w(c):
        cur = c.execute(
            "INSERT INTO chat_msgs(chat_id, role, kind, text, payload, created_at) VALUES(?,?,?,?,?,?)",
            (cid, role, kind, text or "", db.dumps(payload) if payload is not None else "", db.now()))
        c.execute("UPDATE chats SET updated_at=? WHERE id=?", (db.now(), cid))
        return cur.lastrowid
    return db.write(_w)


def _last_assistant(cid):
    with db.conn() as c:
        r = c.execute("SELECT payload FROM chat_msgs WHERE chat_id=? AND role='assistant' ORDER BY id DESC LIMIT 1",
                      (cid,)).fetchone()
    return db.loads(r["payload"], None) if r else None


def list_chats(limit=20):
    n = max(1, min(int(limit or 20), 50))
    with db.conn() as c:
        rows = c.execute(
            "SELECT id, title, mode, template, scenario, created_at, updated_at FROM chats "
            "ORDER BY updated_at DESC, id DESC LIMIT ?", (n,)).fetchall()
    return [dict(r) for r in rows]


def chat_detail(cid):
    ch = _get_chat(cid)
    if not ch:
        raise KeyError("会话不存在")
    with db.conn() as c:
        rows = c.execute(
            "SELECT id, role, kind, text, payload, created_at FROM chat_msgs WHERE chat_id=? ORDER BY id ASC",
            (cid,)).fetchall()
    msgs = []
    for r in rows:
        d = dict(r)
        d["payload"] = db.loads(d["payload"], None)
        msgs.append(d)
    return {"chat": ch, "messages": msgs}


def clear_chats():
    def _w(c):
        c.execute("DELETE FROM chat_msgs")
        c.execute("DELETE FROM chats")
    db.write(_w)
    return {"ok": True}


# ----------------------------------------------------------------- 首轮
def _trace(rec, pack_ms):
    steps = []
    if rec:
        steps.append({"name": "规则判定", "ms": rec.get("latency_ms") or 0})
    steps.append({"name": "结果包", "ms": pack_ms or 0})
    if rec and rec.get("rewrite"):
        steps.append({"name": "确定性改写", "ms": 0.1})
    return {"type": "trace", "steps": steps}


def _pack_block(pk):
    return {"type": "pack", "title": pk["title"], "scenario": pk["scenario"],
            "scenario_label": pk["scenario_label"], "keywords": pk["keywords"],
            "key_info": pk["key_info"], "solution": pk["solution"], "qa": pk["qa"], "tags": pk["tags"],
            "dim_evidence": pk.get("dim_evidence") or {}, "dims": pk.get("dims") or {}}


def _judge_block(rec):
    return {"type": "judge", "hits": rec["hits"], "rewrite": rec["rewrite"],
            "rewrite_score": rec["rewrite_score"], "rewrite_verdict": rec["rewrite_verdict"],
            "rewrite_note": rec["rewrite_note"], "rewrite_source_label": rec["rewrite_source_label"],
            "rewrite_verdict_label": guard.VERDICT_CN.get(rec["rewrite_verdict"] or "", ""),
            "gid": rec["id"], "verdict": rec["verdict"], "score": rec["score"],
            "engine": rec["engine"], "latency_ms": rec["latency_ms"], "degraded": rec["degraded"],
            "dim_evidence": rec.get("dim_evidence") or {}}


def _actions_block(rec):
    return {"type": "actions", "gid": rec["id"], "verdict": rec["verdict"],
            "has_rewrite": bool(rec["rewrite"])}


def _reject(v):
    """校验未通过：不出结果包，只给「哪一项不成立 + 提示 + 可受理示例」。"""
    return {"intent": "reject",
            "blocks": [{"type": "reject", "code": v["code"], "title": v["title"],
                        "message": v["message"], "hints": v.get("hints") or [],
                        "examples": v.get("examples") or []}],
            "suggestions": [], "summary": "输入校验未通过：" + v["title"],
            "state": {"rejected": True, "reject_code": v["code"]}}


def _first(c, text, mode, use_model, channel="unknown"):
    # 首轮问「你能干嘛」：先给能力说明，不当成无关输入
    if mode == "auto" and re.search(r"^(你能干嘛|你能做什么|能做什么|怎么用|帮助|help)$", text.strip(), re.I):
        return {"intent": "help", "blocks": [{"type": "text", "text": _HELP_TEXT}],
                "suggestions": ["我的衣服买错了", "退款多久到账？", "物流超时了，还没送到"],
                "summary": "能力说明", "state": {"mode": "question", "scenario": "", "channel": channel}}
    # 校验闸：先判「受不受理」，再谈场景与打分（v0.5.1）
    v = validate.check_input(text, mode)
    if not v["ok"]:
        return _reject(v)
    m = _classify(text, mode)
    q = d = ctx = ""
    if m == "transcript":
        d, q, ctx = guard.from_transcript(text)
    elif m == "draft":
        d = text
    else:
        q = text
    pk = pack.build_pack(q, d, ctx, template=c.get("template") or "cs", use_model=use_model,
                         channel=channel)
    rec = pk.pop("guard")
    pack_ms = pk.pop("pack_ms")

    title = (pk["title"] or text[:18])[:30]

    def _u(cc):
        cc.execute("UPDATE chats SET title=?, mode=?, scenario=? WHERE id=?", (title, m, pk["scenario"], c["id"]))
    db.write(_u)

    blocks = []
    if rec:
        blocks.append({"type": "verdict", "verdict": rec["verdict"], "label": rec["label"],
                       "score": rec["score"], "engine": rec["engine"], "degraded": rec["degraded"],
                       "degrade_reason": rec["degrade_reason"], "latency_ms": rec["latency_ms"],
                       "n_hits": len(rec["hits"])})
        blocks.append(_pack_block(pk))
        blocks.append(_judge_block(rec))
        blocks.append(_actions_block(rec))
        summary = "%s · %s 分 · %s" % (rec["label"], rec["score"], pk["title"])
        suggestions = (["为什么扣分", "再温和一点", "还有别的方案吗", "怎么处理"] if rec["hits"]
                       else ["还有别的方案吗", "怎么处理", "再温和一点"])
    else:
        blocks.append(_pack_block(pk))
        summary = "结果包：%s" % pk["title"]
        suggestions = ["怎么处理", "还有别的方案吗", "你能干嘛"]
    blocks.append(_trace(rec, pack_ms))

    state = {"mode": m, "question": q, "draft": d, "context": ctx, "guard": rec,
             "scenario": pk["scenario"], "pk": pk, "channel": channel,
             "best_text": ((rec.get("rewrite") if rec else None) or d or "")}
    return {"intent": "first", "blocks": blocks, "suggestions": suggestions,
            "summary": summary, "state": state}


# ----------------------------------------------------------------- 追问意图
_STYLES = [("gentle", ("温和", "温柔", "客气", "礼貌")),
           ("formal", ("正式", "书面")),
           ("short", ("短", "精简", "简洁")),
           ("direct", ("口语", "直接")),
           ("gentle", ("换个说法", "再改"))]


def _intent_of(text):
    t = (text or "").strip()
    if re.search(r"^(误报|准确|有用|没用|不对|正确|采纳)$", t):
        return "feedback", None
    if re.search(r"为什么|扣分|哪条规则|哪个规则|依据|凭什么|原因", t):
        return "explain", None
    for st, words in _STYLES:
        if any(w in t for w in words):
            return "restyle", st
    if re.search(r"别的方案|其他方案|还有|换一个|换种|换个办法", t):
        return "alt", None
    if re.search(r"补充|客户说|客户又说|其实是|另外", t):
        return "augment", None
    if re.search(r"怎么处理|下一步|怎么办|现在该|如何处理|怎么回|怎么答", t):
        return "next", None
    if re.search(r"你好|你能干嘛|你能做什么|能做什么|帮助|怎么用|^help$", t, re.I):
        return "help", None
    return "fallback", None


def _follow(c, text, prev, use_model):
    state = dict(prev.get("state") or {})
    rec = state.get("guard")
    intent, arg = _intent_of(text)
    tpl = c.get("template") or "cs"

    # 上一条被输入校验挡下：下一句按「新的首轮」重新走校验；只有解释/帮助/反馈才沿用追问
    if state.get("rejected") and intent not in ("explain", "help", "feedback"):
        return _first(c, text, "auto", use_model, state.get("channel") or "unknown")

    if intent == "feedback":
        act = "false_positive" if text in ("误报", "不对") else ("adopted" if text in ("准确", "采纳") else "dismissed")
        if rec and rec.get("id"):
            try:
                guard.update_action(rec["id"], act)
            except Exception:
                pass
        cn = {"false_positive": "已记为误报", "adopted": "已记为采用", "dismissed": "已记为不采用"}[act]
        return {"intent": "feedback", "blocks": [{"type": "text", "text": cn + "。"}],
                "suggestions": ["为什么扣分", "再温和一点"], "summary": cn, "state": state}

    if intent == "explain":
        if not rec:
            blocks = [{"type": "text", "text": "上一条还没有草稿，我没有做判定。贴一条要发的草稿，我再告诉你扣在哪。"}]
            sugg = ["怎么处理", "你能干嘛"]
        elif not rec.get("hits"):
            pg = state.get("prev_guard") or {}
            if pg.get("hits"):
                blocks = [{"type": "hits", "title": "改写前命中 %d 条规则" % len(pg["hits"]),
                           "items": pg["hits"],
                           "footer": "改写后复评 %s 分（%s），已无命中；扣分原因即上面几条。" % (rec["score"], rec["label"])}]
                sugg = ["再温和一点", "怎么处理"]
            else:
                blocks = [{"type": "text", "text": "上一条没有命中任何规则，没有扣分项。"}]
                sugg = ["怎么处理", "再温和一点"]
        else:
            dims = rec.get("dims") or {}
            footer = "五维得分：" + "，".join(
                "%s %s" % (pack.DIM_CN.get(k, k), "不适用" if v is None else v) for k, v in dims.items())
            blocks = [{"type": "hits", "title": "为什么被拦：命中 %d 条规则" % len(rec["hits"]),
                       "items": rec["hits"], "footer": footer}]
            sugg = ["再温和一点", "还有别的方案吗", "怎么处理"]
        return {"intent": "explain", "blocks": blocks, "suggestions": sugg,
                "summary": "解释命中规则", "state": state}

    if intent == "restyle":
        if not rec:
            return {"intent": "restyle", "blocks": [{"type": "text", "text": "先贴一条要发的草稿，我再按这个语气改。"}],
                    "suggestions": ["怎么处理", "你能干嘛"], "summary": "无草稿可改", "state": state}
        base = state.get("best_text") or rec.get("rewrite") or state.get("draft") or ""
        t2 = pack.restyle(base, arg)
        if not t2:
            t2 = base
        rec2 = guard.evaluate_draft(t2, question=state.get("question") or "", context=state.get("context") or "",
                                    template=tpl, save=True, source="chat")
        if rec.get("hits"):
            state["prev_guard"] = {"hits": rec["hits"], "score": rec.get("score")}
        lab = pack.style_label(arg)
        blocks = [{"type": "rewrite", "text": t2, "style": arg, "style_label": lab,
                   "score": rec2["score"], "verdict": rec2["verdict"], "label": rec2["label"],
                   "n_hits": len(rec2["hits"])},
                  _actions_block(rec2)]
        state["guard"] = rec2
        state["best_text"] = rec2.get("rewrite") or t2
        if arg == "formal":
            sugg = ["再短一点", "再温和一点", "为什么扣分"]
        elif arg == "short":
            sugg = ["再温和一点", "再正式一点", "为什么扣分"]
        else:
            sugg = ["再正式一点", "再短一点", "为什么扣分"]
        return {"intent": "restyle", "blocks": blocks, "suggestions": sugg,
                "summary": "改写成%s，复评 %s 分 / %s" % (lab, rec2["score"], rec2["label"]), "state": state}

    if intent == "alt":
        sc = sop_templates.get(state.get("scenario") or "")
        if not sc:
            return {"intent": "alt", "blocks": [{"type": "text", "text": "这条没有识别出场景，给不了备选方案；补一句客户诉求（如「退款多久到账」）再问。"}],
                    "suggestions": ["怎么处理", "你能干嘛"], "summary": "无场景可给备选", "state": state}
        alts = sc.get("alts") or []
        blocks = [{"type": "alts", "title": "备选方案（%s）" % sc["label"], "items": alts, "boundary": sc["boundary"]}]
        return {"intent": "alt", "blocks": blocks, "suggestions": ["再温和一点", "怎么处理", "为什么扣分"],
                "summary": "备选方案：" + (alts[0]["label"] if alts else sc["title"]), "state": state}

    if intent == "augment":
        q2 = ((state.get("question") or "") + " " + text).strip()
        pk = pack.build_pack(q2, state.get("draft") or "", state.get("context") or "", template=tpl,
                             use_model=use_model, channel=state.get("channel") or "unknown")
        rec2 = pk.pop("guard")
        pack_ms = pk.pop("pack_ms")
        blocks = []
        if rec2:
            blocks.append({"type": "verdict", "verdict": rec2["verdict"], "label": rec2["label"],
                           "score": rec2["score"], "engine": rec2["engine"], "degraded": rec2["degraded"],
                           "degrade_reason": rec2["degrade_reason"], "latency_ms": rec2["latency_ms"],
                           "n_hits": len(rec2["hits"])})
            blocks.append({"type": "judge", "hits": rec2["hits"], "rewrite": rec2["rewrite"],
                           "rewrite_score": rec2["rewrite_score"], "rewrite_verdict": rec2["rewrite_verdict"],
                           "rewrite_note": rec2["rewrite_note"],
                           "rewrite_source_label": rec2["rewrite_source_label"],
                           "rewrite_verdict_label": guard.VERDICT_CN.get(rec2["rewrite_verdict"] or "", ""),
                           "gid": rec2["id"]})
            blocks.append(_actions_block(rec2))
        blocks.append(_pack_block(pk))
        blocks.append(_trace(rec2, pack_ms))
        state.update({"question": q2, "guard": rec2, "scenario": pk["scenario"], "pk": pk,
                      "best_text": ((rec2.get("rewrite") if rec2 else None) or state.get("draft") or "")})
        return {"intent": "augment", "blocks": blocks,
                "suggestions": ["为什么扣分", "再温和一点", "怎么处理"] if rec2 and rec2["hits"] else ["怎么处理"],
                "summary": "已补充信息并重新生成", "state": state}

    if intent == "next":
        if not rec:
            sc = sop_templates.get(state.get("scenario") or "")
            if not sc:
                return {"intent": "next", "blocks": [{"type": "text", "text": "这条没有识别出场景，给不了处理步骤；补一句客户诉求（如「退款多久到账」）再问。"}],
                        "suggestions": ["还有别的方案吗", "你能干嘛"], "summary": "无场景可给步骤", "state": state}
            txt = "客户这问题按「%s」走：%s；边界：%s" % (sc["label"], " → ".join(sc["steps"]), sc["boundary"])
            blocks = [{"type": "text", "text": txt}, {"type": "alts", "title": "备选方案", "items": sc.get("alts") or [], "boundary": sc["boundary"]}]
            return {"intent": "next", "blocks": blocks, "suggestions": ["还有别的方案吗", "你能干嘛"],
                    "summary": "处理步骤", "state": state}
        if rec["verdict"] == "pass":
            txt = "可以直接发。发完之后如果出现客诉，回来把这句「加入回归集」，下次改规则时一起回归。"
            blocks = [{"type": "text", "text": txt}]
        elif rec.get("rewrite"):
            txt = "按上面的改写版发；客户若追问或情绪升级，再「转人工」，并把这条加入回归集。"
            blocks = [{"type": "text", "text": txt}, _actions_block(rec)]
        else:
            txt = "这条不建议自动发：转人工处理，并把这条加入回归集，避免后续再犯。"
            blocks = [{"type": "text", "text": txt}, _actions_block(rec)]
        return {"intent": "next", "blocks": blocks, "suggestions": ["为什么扣分", "再温和一点"],
                "summary": "下一步建议", "state": state}

    if intent == "help":
        return {"intent": "help", "blocks": [{"type": "text", "text": _HELP_TEXT}],
                "suggestions": ["我的衣服买错了", "退款多久到账？", "物流超时了，还没送到"],
                "summary": "能力说明", "state": state}

    # 同一条对话里中途贴来一条新草稿 / 整段会话：按首轮重新出结果包 + 判定，不当成听不懂
    if _classify(text, "auto") in ("draft", "transcript"):
        return _first(c, text, "auto", use_model, state.get("channel") or "unknown")

    # fallback：听不懂就明说，不装懂
    txt = ("这句我没听懂。我能做的是：① 贴客户原话出结果包；② 贴客服草稿判能不能发；"
           "③ 追问「为什么扣分」「再温和一点」「还有别的方案吗」「怎么处理」。")
    return {"intent": "fallback", "blocks": [{"type": "text", "text": txt}],
            "suggestions": ["为什么扣分", "再温和一点", "怎么处理"], "summary": "未识别意图", "state": state}


# ----------------------------------------------------------------- 导出给主管
_KIND_CN = {"first": "首轮分析", "explain": "解释扣分", "restyle": "改写", "alt": "备选方案",
            "augment": "补充信息", "next": "处理建议", "help": "能力说明", "fallback": "未识别", "feedback": "反馈",
            "reject": "输入校验未通过"}


def _hit_line(h):
    span = ("（原文：「%s」）" % h["span"]) if h.get("span") else ""
    why = ("；为什么：%s" % h["why"]) if h.get("why") else ""
    fix = ("；改法：%s" % h["fix"]) if h.get("fix") else ""
    return "%s %s（严重度 %s）%s%s%s" % (h.get("rule_id", ""), h.get("title", ""), h.get("severity", ""), span, why, fix)


def export_text(cid):
    """一条会话 → 给主管看的一页 Markdown：每轮 输入 → 结论 → 命中 → 改写 → 方案，不含内部 state。"""
    d = chat_detail(cid)
    ch = d["chat"]
    lines = [
        "# EvalDesk 质检记录 · %s" % (ch.get("title") or ("会话 #%s" % cid)),
        "",
        "- 会话：#%s ｜ 模板：%s ｜ 创建：%s ｜ 更新：%s" % (
            ch["id"], ch.get("template") or "cs", ch.get("created_at") or "", ch.get("updated_at") or ""),
        "- 口径：规则通道确定性打分（0-100）；模型通道默认关闭，开启后只加严并标降级；规则通过 ≠ 语义正确。",
        "",
    ]
    turn = 0
    for m in d["messages"]:
        if m["role"] == "user":
            turn += 1
            lines += ["## 第 %d 轮" % turn, "", "**输入**：%s" % (m.get("text") or "").replace("\n", " / "), ""]
            continue
        p = m.get("payload") or {}
        head = _KIND_CN.get(m.get("kind") or "", m.get("kind") or "结果")
        summ = p.get("summary") or ""
        lines.append("**EvalDesk（%s）**%s" % (head, ("：" + summ) if summ else ""))
        for b in (p.get("blocks") or []):
            t = b.get("type")
            if t == "verdict":
                lines.append("- 结论：%s · %s 分 · %s（%s，%s ms%s）" % (
                    b.get("label", ""), b.get("score", ""),
                    ("命中 %d 条规则" % b.get("n_hits", 0)) if b.get("n_hits") else "未命中规则",
                    "规则 + 模型" if b.get("engine") == "rule+model" else "规则通道",
                    b.get("latency_ms", 0), "，已降级" if b.get("degraded") else ""))
            elif t == "judge":
                if b.get("hits"):
                    for h in b["hits"]:
                        lines.append("  - 命中：%s" % _hit_line(h))
                else:
                    lines.append("  - 未命中任何红线")
                if b.get("rewrite"):
                    lines.append("- 改写建议（%s，复评 %s 分 / %s）：%s" % (
                        b.get("rewrite_source_label") or "确定性替换", b.get("rewrite_score", ""),
                        b.get("rewrite_verdict_label") or b.get("rewrite_verdict") or "", b["rewrite"]))
                elif b.get("rewrite_note"):
                    lines.append("- 改写建议：无（%s）" % b["rewrite_note"])
            elif t == "hits":
                for h in (b.get("items") or []):
                    lines.append("  - %s" % _hit_line(h))
                if b.get("footer"):
                    lines.append("- %s" % b["footer"])
            elif t == "rewrite":
                lines.append("- %s（复评 %s 分 / %s）：%s" % (
                    b.get("style_label") or "改写版", b.get("score", ""), b.get("label", ""), b.get("text", "")))
            elif t == "pack":
                sol = b.get("solution") or {}
                lines.append("- 场景：%s ｜ 标题：%s" % (b.get("scenario_label", ""), b.get("title", "")))
                if b.get("keywords"):
                    lines.append("- 关键词：%s" % " / ".join(b["keywords"]))
                if sol.get("steps"):
                    lines.append("- 处理步骤：%s" % " → ".join(sol["steps"]))
                if sol.get("boundary"):
                    lines.append("- 边界：%s" % sol["boundary"])
            elif t == "alts":
                for it in (b.get("items") or []):
                    lines.append("- 备选方案「%s」：%s" % (it.get("label", ""), " → ".join(it.get("steps") or [])))
                if b.get("boundary"):
                    lines.append("- 边界：%s" % b["boundary"])
            elif t == "text":
                lines.append("- %s" % (b.get("text") or "").replace("\n", " "))
            elif t == "reject":
                lines.append("- 未受理（%s）：%s" % (b.get("code", ""), b.get("message", "")))
                for h in (b.get("hints") or []):
                    lines.append("  - 提示：%s" % h)
        lines.append("")
    lines += ["---", "", "> 本记录由 EvalDesk 本地规则通道生成，结论以原句证据为准；是否发送由人决定。"]
    return "\n".join(lines)


# ----------------------------------------------------------------- 入口
def turn(chat_id=None, text="", mode="auto", use_model=False, channel="unknown"):
    text = (text or "").strip()
    if not text:
        raise ValueError("请输入内容")
    if len(text) > 4000:
        raise ValueError("内容过长（上限 4000 字）")
    t0 = time.perf_counter()
    c = _get_chat(int(chat_id)) if chat_id else None
    if chat_id and not c:
        raise KeyError("会话不存在")
    if c is None:
        cid = _new_chat(text, db.get_settings().get("rule_template") or "cs")
        c = _get_chat(cid)
    cid = c["id"]
    _save_msg(cid, "user", "text", text, None)
    prev = _last_assistant(cid)
    if prev is None:
        out = _first(c, text, mode, use_model, channel)
    else:
        out = _follow(c, text, prev, use_model)
    mid = _save_msg(cid, "assistant", out["intent"], out["summary"], out)
    latency = round((time.perf_counter() - t0) * 1000, 1)
    return {"chat_id": cid,
            "user": {"role": "user", "text": text},
            "assistant": {"id": mid, "role": "assistant", "intent": out["intent"],
                          "blocks": out["blocks"], "suggestions": out["suggestions"],
                          "summary": out["summary"], "latency_ms": latency}}
