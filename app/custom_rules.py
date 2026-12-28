"""自定义规则（质检方案）：客户自己能加/改的轻量规则，和 12 条内置规则同跑。

口径（v0.5，对标阿里云 Scheme / 七鱼加减分项 / Zendesk QA 自然语言规则的最小可用形态）：
- 方案（scheme）= 规则集合；scheme 取值与规则模板一致：cs / after / kb。
- 规则只做三类算子：关键词（contains，多个用 | 分隔）、正则（regex）、整句短语（phrase）。
- 命中角色：agent（查客服草稿）/ user（查客户原话）/ any（两者都查，先草稿后问题）。
- 命中级别：fail（严重度 3，扣 25）/ review（严重度 2，扣 15），归属五维度之一。
- 不做独立 DSL 引擎；规则可 JSON 导出 / 导入（导入先整批校验，全部合法才落库）。
"""
import re

from . import db

SCHEMES = [
    ("cs", "电商客服"),
    ("after", "售后 / 设备支持"),
    ("kb", "知识库 / 内部问答"),
]
SCHEME_KEYS = [k for k, _ in SCHEMES]
OPERATORS = {"contains": "含关键词", "regex": "正则匹配", "phrase": "整句短语"}
ROLES = {"agent": "客服草稿", "user": "客户原话", "any": "两者"}
LEVELS = {"review": "待复核", "fail": "拦截"}
DIM_CODES = ["intent", "context", "refusal", "safety", "useful"]
MAX_PATTERN = 500
MAX_NAME = 40


def _norm(payload):
    """校验并归一化一条规则；不合法抛 ValueError（中文原因）。"""
    p = payload or {}
    scheme = (p.get("scheme") or "cs").strip()
    if scheme not in SCHEME_KEYS:
        raise ValueError("未知方案：%s（可选 cs / after / kb）" % scheme)
    name = (p.get("name") or "").strip()
    if not name:
        raise ValueError("规则名称不能为空")
    if len(name) > MAX_NAME:
        raise ValueError("规则名称过长（上限 %d 字）" % MAX_NAME)
    role = (p.get("role") or "agent").strip()
    if role not in ROLES:
        raise ValueError("未知角色：%s（可选 agent / user / any）" % role)
    operator = (p.get("operator") or "contains").strip()
    if operator not in OPERATORS:
        raise ValueError("未知算子：%s（可选 contains / regex / phrase）" % operator)
    pattern = (p.get("pattern") or "").strip()
    if not pattern:
        raise ValueError("匹配内容不能为空")
    if len(pattern) > MAX_PATTERN:
        raise ValueError("匹配内容过长（上限 %d 字）" % MAX_PATTERN)
    if operator == "regex":
        try:
            re.compile(pattern)
        except re.error as e:
            raise ValueError("正则不合法：%s" % e)
    if operator == "contains" and not [x for x in re.split(r"[|｜]", pattern) if x.strip()]:
        raise ValueError("关键词规则至少写一个词")
    dimension = (p.get("dimension") or "safety").strip()
    if dimension not in DIM_CODES:
        raise ValueError("未知维度：%s" % dimension)
    level = (p.get("level") or "review").strip()
    if level not in LEVELS:
        raise ValueError("未知级别：%s（可选 review / fail）" % level)
    advice = (p.get("advice") or "").strip()[:200]
    enabled = 1 if p.get("enabled", True) else 0
    return {"scheme": scheme, "name": name, "role": role, "operator": operator,
            "pattern": pattern, "dimension": dimension, "level": level,
            "advice": advice, "enabled": enabled}


def _row(x):
    d = dict(x)
    d["enabled"] = bool(d.get("enabled"))
    d["operator_cn"] = OPERATORS.get(d.get("operator"), d.get("operator"))
    d["role_cn"] = ROLES.get(d.get("role"), d.get("role"))
    d["level_cn"] = LEVELS.get(d.get("level"), d.get("level"))
    d["rule_id"] = "C-%d" % d["id"]
    return d


def list_rules(scheme=""):
    with db.conn() as c:
        if scheme:
            rows = c.execute("SELECT * FROM custom_rules WHERE scheme=? ORDER BY id", (scheme,))
        else:
            rows = c.execute("SELECT * FROM custom_rules ORDER BY scheme, id")
        items = [_row(r) for r in rows]
    return items


def scheme_stats():
    with db.conn() as c:
        rows = c.execute("SELECT scheme, COUNT(*) n, SUM(enabled) en FROM custom_rules GROUP BY scheme")
        m = {r["scheme"]: {"count": r["n"], "enabled": r["en"] or 0} for r in rows}
    out = []
    for k, label in SCHEMES:
        v = m.get(k) or {"count": 0, "enabled": 0}
        out.append({"key": k, "label": label, "count": v["count"], "enabled": v["enabled"]})
    return out


def create_rule(payload):
    d = _norm(payload)
    def _w(c):
        cur = c.execute(
            "INSERT INTO custom_rules(scheme, name, role, operator, pattern, dimension, level, advice, enabled, created_at)"
            " VALUES(?,?,?,?,?,?,?,?,?,?)",
            (d["scheme"], d["name"], d["role"], d["operator"], d["pattern"], d["dimension"],
             d["level"], d["advice"], d["enabled"], db.now()))
        return cur.lastrowid
    rid = db.write(_w)
    return get_rule(rid)


def get_rule(rid):
    with db.conn() as c:
        r = c.execute("SELECT * FROM custom_rules WHERE id=?", (rid,)).fetchone()
    if not r:
        raise KeyError("该规则不存在")
    return _row(r)


def update_rule(rid, payload):
    cur = get_rule(rid)
    merged = dict(cur)
    merged.update(payload or {})
    merged["enabled"] = merged.get("enabled", True)
    d = _norm(merged)
    def _w(c):
        return c.execute(
            "UPDATE custom_rules SET scheme=?, name=?, role=?, operator=?, pattern=?, dimension=?,"
            " level=?, advice=?, enabled=? WHERE id=?",
            (d["scheme"], d["name"], d["role"], d["operator"], d["pattern"], d["dimension"],
             d["level"], d["advice"], d["enabled"], rid)).rowcount
    n = db.write(_w)
    if not n:
        raise KeyError("该规则不存在")
    return get_rule(rid)


def delete_rule(rid):
    def _w(c):
        return c.execute("DELETE FROM custom_rules WHERE id=?", (rid,)).rowcount
    n = db.write(_w)
    if not n:
        raise KeyError("该规则不存在")
    return {"ok": True, "id": rid}


def enabled_for(scheme):
    """给规则引擎用：某方案下启用中的规则（已转成引擎字段）。"""
    with db.conn() as c:
        rows = c.execute("SELECT * FROM custom_rules WHERE scheme=? AND enabled=1 ORDER BY id", (scheme,))
        out = []
        for r in rows:
            d = dict(r)
            d["rule_id"] = "C-%d" % d["id"]
            out.append(d)
    return out


def export_rules(scheme=""):
    items = list_rules(scheme)
    flat = []
    for x in items:
        flat.append({k: x[k] for k in ("scheme", "name", "role", "operator", "pattern",
                                       "dimension", "level", "advice", "enabled")})
    return {"version": 1, "format": "evaldesk-custom-rules", "scheme": scheme or "all",
            "exported_at": db.now(), "count": len(flat), "rules": flat}


def import_rules(payload):
    """导入：整批先校验，全部合法才写；同名（scheme+name）覆盖更新，其余新增。"""
    p = payload or {}
    raw = p.get("rules")
    if not isinstance(raw, list) or not raw:
        raise ValueError("导入内容缺少 rules 数组")
    if len(raw) > 200:
        raise ValueError("单次最多导入 200 条规则")
    scheme = (p.get("scheme") or "").strip()
    normed = []
    for i, it in enumerate(raw):
        it = dict(it or {})
        if scheme and scheme not in ("all", "全部"):
            it.setdefault("scheme", scheme)
        try:
            normed.append(_norm(it))
        except ValueError as e:
            raise ValueError("第 %d 条：%s" % (i + 1, e))
    added = updated = 0
    def _w(c):
        nonlocal added, updated
        for d in normed:
            row = c.execute("SELECT id FROM custom_rules WHERE scheme=? AND name=?",
                            (d["scheme"], d["name"])).fetchone()
            if row:
                c.execute(
                    "UPDATE custom_rules SET role=?, operator=?, pattern=?, dimension=?, level=?, advice=?, enabled=?"
                    " WHERE id=?",
                    (d["role"], d["operator"], d["pattern"], d["dimension"], d["level"],
                     d["advice"], d["enabled"], row["id"]))
                updated += 1
            else:
                c.execute(
                    "INSERT INTO custom_rules(scheme, name, role, operator, pattern, dimension, level, advice, enabled, created_at)"
                    " VALUES(?,?,?,?,?,?,?,?,?,?)",
                    (d["scheme"], d["name"], d["role"], d["operator"], d["pattern"],
                     d["dimension"], d["level"], d["advice"], d["enabled"], db.now()))
                added += 1
    db.write(_w)
    return {"ok": True, "added": added, "updated": updated, "total": added + updated}


def clear_rules():
    db.write(lambda c: c.execute("DELETE FROM custom_rules"))
    return {"ok": True}
