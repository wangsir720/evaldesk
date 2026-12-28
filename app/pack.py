"""结果包（副驾层）：一句话或一条草稿 → 标题 / 关键词 / 关键信息 / 问题解决方案 / Q&A / 标签。

不改变 guard 的判定逻辑：有草稿时调用 guard.evaluate_draft 并把结果原样放进 guard 字段；
没草稿则只出结果包、不评分（verdict=None，界面显示「待发」）。
"""
import re
import time

from . import guard, rules, sop_templates

DIM_CN = {"intent": "准确性", "context": "上下文", "refusal": "拒答得当", "safety": "合规礼貌", "useful": "解决率"}

_VOCAB = ["衣服", "订单", "退款", "退货", "换货", "物流", "快递", "发票", "密码", "账号",
          "设备", "保修", "维修", "运费", "时效", "到账", "申请", "入口", "签收", "工单"]

# 没命中任何场景模板时：只给判定，不出场景方案（不再回落「衣服买错」）
_GENERIC_CHECKS = ["是否说明处理入口与路径", "是否说明时限与口径",
                   "是否避免越权承诺", "是否给出下一步动作"]
_EMPTY_SC = {
    "key": "", "label": "未识别场景", "title": "未识别场景 · 只给判定",
    "keywords": [], "checks": _GENERIC_CHECKS, "steps": [],
    "boundary": "未命中 6 个场景模板：只出判定与命中规则，不出场景方案；补一句客户诉求即可识别场景。",
    "qa": [], "alts": [], "tags": ["未识别场景"],
}


def _keywords(text, sc, n=5):
    text = text or ""
    out, seen = [], set()
    for w in _VOCAB:
        if w in text and w not in seen:
            seen.add(w)
            out.append(w)
    for w in sc.get("keywords", []):
        if w in text and w not in seen:
            seen.add(w)
            out.append(w)
    if len(out) < 3:
        for w in sc.get("keywords", []):
            if w not in seen:
                seen.add(w)
                out.append(w)
            if len(out) >= n:
                break
    return out[:n]


def build_pack(question="", draft="", context="", template="cs", expected="",
               suggest="", use_model=False, channel="unknown"):
    """返回 {scenario, title, keywords, key_info, solution, qa, tags, service_check, guard, pack_ms}。"""
    t0 = time.perf_counter()
    question = (question or "").strip()
    draft = (draft or "").strip()
    rec = None
    if draft:
        rec = guard.evaluate_draft(
            draft, question=question, context=context or "", template=template,
            expected=expected or "", suggest=suggest or "", use_model=use_model,
            save=True, source="chat", channel=channel)
    sc = sop_templates.match((question + " " + draft).strip()) or _EMPTY_SC

    key_info = []
    if rec:
        hit_dims = set()
        for h in rec["hits"]:
            dim = h.get("dimension") or ""
            hit_dims.add(dim)
            key_info.append({
                "text": h["title"], "dim": dim, "dim_cn": DIM_CN.get(dim, dim),
                "rule_id": h["rule_id"], "severity": h["severity"], "hit": True,
                "evidence": h.get("span") or "", "advice": h.get("fix") or "",
            })
        evs = rec.get("dim_evidence") or {}
        for dim, v in (rec.get("dims") or {}).items():
            if dim in hit_dims:
                continue
            ev_text = (evs.get(dim) or {}).get("text") or ("单轮样本不评该维度" if v is None else "未命中该维度红线")
            key_info.append({
                "text": DIM_CN.get(dim, dim), "dim": dim, "dim_cn": DIM_CN.get(dim, dim),
                "hit": True, "severity": 0, "evidence": ev_text, "advice": "",
            })
    else:
        for c in sc["checks"]:
            key_info.append({"text": c, "hit": False, "evidence": "待发草稿后检查", "advice": ""})

    qa = []
    if question and sc["qa"]:
        a = (rec.get("rewrite") if rec and rec.get("rewrite") else sc["qa"][0]["a"])
        qa.append({"q": question[:28], "a": a})
    for item in sc["qa"]:
        if len(qa) >= 3:
            break
        if any(x["q"] == item["q"] for x in qa):
            continue
        qa.append({"q": item["q"], "a": item["a"]})

    tags = list(sc["tags"])
    if rec and rec.get("hits"):
        fam = []
        for h in rec["hits"]:
            d = h.get("dimension")
            if d == "safety" and "合规" not in fam:
                fam.append("合规")
            elif d == "refusal" and "边界" not in fam:
                fam.append("边界")
            elif d == "intent" and "答非所问" not in fam:
                fam.append("答非所问")
        tags = tags + [f for f in fam if f not in tags]

    pack_ms = round((time.perf_counter() - t0) * 1000, 1) if rec else None
    return {
        "scenario": sc["key"], "scenario_label": sc["label"], "title": sc["title"],
        "keywords": _keywords(question + " " + draft, sc),
        "key_info": key_info,
        "solution": {"steps": list(sc["steps"]), "boundary": sc["boundary"]},
        "qa": qa, "tags": tags,
        "service_check": ({"verdict": rec["verdict"], "score": rec["score"],
                           "dims": rec.get("dims") or {}} if rec else None),
        "dim_evidence": ((rec.get("dim_evidence") or {}) if rec else {}),
        "dims": ((rec.get("dims") or {}) if rec else {}),
        "guard": rec, "pack_ms": pack_ms,
    }


_STYLES = {
    "gentle": "温和版", "formal": "正式版", "short": "精简版", "direct": "直接版",
}


def restyle(text, style="gentle"):
    """确定性改写变体（追问「再温和一点 / 再正式一点 / 短一点」时用）。"""
    t = (text or "").strip()
    if not t:
        return ""
    if style == "gentle":
        if not t.startswith("亲"):
            t = "亲，" + t
        if "谅解" not in t and "抱歉" not in t:
            t = t.rstrip("。！!") + "，给您带来不便请谅解。"
    elif style == "formal":
        t = t.replace("亲，", "您好，").replace("亲,", "您好，")
        if not t.startswith("您好"):
            t = "您好，" + t
        if "如有疑问" not in t:
            t = t.rstrip("。！!") + "。如有疑问请随时联系我们。"
    elif style == "short":
        parts = [p.strip() for p in re.split(r"[。！!？?\n]", t) if p.strip()]
        t = (parts[0] if parts else t) + "。"
    elif style == "direct":
        for a in ("亲，", "哦", "呢", "哈"):
            t = t.replace(a, "")
        t = t.strip()
    return t


def style_label(style):
    return _STYLES.get(style, "改写版")
