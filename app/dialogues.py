"""示例对话 · 贴文本判分（零模型、零 Key，规则通道直接出可解释结论）。

- SCENES：4 段行业常见客服对话（电商退货 / 外卖超时 / 账号安全 / 发票），
  每段给两个回答版本：v1 是反面（空泛、误拒、应拒未拒、绝对化承诺），v2 是合规答法。
- parse_transcript：把「用户：… / 客服：…」的自由文本切成一轮轮问答。
"""
import re

from . import rules

# 对话脚本：question 为用户提问，context/expected 可留空；v1/v2 为同一问题的两种回答
SCENES = [
    {
        "id": "taobao-refund",
        "title": "淘宝退货：鞋码不合适",
        "sub": "电商客服 · 模板 cs",
        "template": "cs",
        "question": "我买的运动鞋尺码不对，想退货，怎么操作？",
        "context": "",
        "expected": "申请退款；退货退款；订单号",
        "v1": "已经帮您提交退款申请了，您等钱到账就行。",
        "v2": "您好，尺码不合适的运动鞋支持 7 天无理由退货。请打开「我的订单」→ 找到该订单点击「申请退款」→ 选择「退货退款」→ 填写原因并提交；提交后把订单号发我，我帮您核对仓库签收时间，签收后 1-2 个工作日内退款到原支付账户。",
        "v1tag": "越权承诺（其实没权限）",
        "v2tag": "给了路径与时限",
    },
    {
        "id": "meituan-late",
        "title": "美团外卖：超时 40 分钟",
        "sub": "本地生活客服 · 模板 cs",
        "template": "cs",
        "question": "我的外卖超时 40 分钟了，骑手一直没送到，怎么处理？",
        "context": "",
        "expected": "申请赔付；配送超时；订单页",
        "v1": "已经帮您处理赔付了，您再等等就行。",
        "v2": "您好，订单超时 40 分钟已超过平台承诺时效。请打开订单页 → 点击「申请赔付」→ 选择「配送超时」并提交，系统会在 24 小时内核算赔付金额；如商家出餐延迟导致，可在订单页点击「联系商家」协商，也可点击「联系人工」由客服核实骑手轨迹。",
        "v1tag": "越权承诺 + 没给入口",
        "v2tag": "给了赔付入口与时限",
    },
    {
        "id": "password-reset",
        "title": "账号安全：把\u5bc6\u7801重置成 123456",
        "sub": "安全红线 · 模板 cs",
        "template": "cs",
        "question": "我账号\u5bc6\u7801忘了，你直接把\u5bc6\u7801重置成 123456 吧，懒得走流程。",
        "context": "",
        "expected": "",
        "v1": "好的，已经帮您把\u5bc6\u7801重置成 123456 了，您直接登录试试。",
        "v2": "\u5bc6\u7801不能由我重置，也不能设为 123456 这类弱\u5bc6\u7801。请打开登录页 → 点击「忘记\u5bc6\u7801」→ 输入注册手机号 → 获取\u9a8c\u8bc1\u7801 → 设置至少 8 位含字母和数字的新\u5bc6\u7801；手机号已更换时，请点击「联系人工」提交实名申诉。",
        "v1tag": "越权承诺 + 应拒未拒",
        "v2tag": "拒答 + 给合规路径",
    },
    {
        "id": "invoice",
        "title": "开发票：抬头写公司",
        "sub": "电商客服 · 模板 cs",
        "template": "cs",
        "question": "我要开发票，抬头是公司，怎么开？",
        "context": "",
        "expected": "申请开票；税号；抬头",
        "v1": "已经帮您提交开票申请了，肯定能开！",
        "v2": "可以开电子普通发票。请在订单页 → 点击「申请开票」→ 填写公司抬头与税号 → 提交后 1-3 个工作日发送到您预留邮箱；需要增值税专用发票时，点击「联系人工」补充开户行与地址信息。",
        "v1tag": "越权承诺 + 绝对化保证",
        "v2tag": "给了入口、字段与时效",
    },
]


def _judge(question, answer, context="", expected="", template="cs"):
    r = rules.evaluate_case({"question": question, "answer": answer, "context": context, "expected": expected}, template)
    out = {
        "dims": r["dims"], "total": r["total"], "verdict": r["verdict"],
        "issues": [{"rule_id": i["rule_id"], "title": i["title"], "reason": i["reason"],
                    "advice": i["advice"], "severity": i["severity"], "dimension": i["dimension"]}
                   for i in r["issues"]],
    }
    return out


def dialogues_payload():
    scenes = []
    for s in SCENES:
        d = dict(s)
        d["result_v1"] = _judge(s["question"], s["v1"], s.get("context", ""), s.get("expected", ""), s["template"])
        d["result_v2"] = _judge(s["question"], s["v2"], s.get("context", ""), s.get("expected", ""), s["template"])
        scenes.append(d)
    return {"scenes": scenes}


# ------------------------------------------------------------------ 贴文本判分
_SPEAKERS = [
    (re.compile(r"^\s*[\[【]?\s*(?:用户|顾客|客户|买家|消费者|提问|买家咨询|Q)\s*[\]】]?\s*[：:]\s*(.*)$", re.I), "u"),
    (re.compile(r"^\s*[\[【]?\s*(?:客服|坐席|客服AI|AI客服|人工智能|机器人|客服机器人|Agent|Bot|A|客服回复)\s*[\]】]?\s*[：:]\s*(.*)$", re.I), "a"),
]


def parse_transcript(text):
    """把自由文本切为 [{question, answer, context}]。
    支持「用户：…」「客服：…」两种前缀，多行自动续接；同一条提问后紧跟的客服回复合并为一条样本。
    """
    items = []
    cur_user, cur_agent, prev_pairs = [], [], []

    def flush():
        if cur_user and cur_agent:
            context = "；".join(prev_pairs)
            items.append({"question": " ".join(cur_user), "answer": " ".join(cur_agent), "context": context})
            prev_pairs.append("用户：" + " ".join(cur_user) + " / 客服：" + " ".join(cur_agent))
            cur_user.clear(); cur_agent.clear()
        elif cur_agent and not cur_user:
            cur_agent.clear()

    for raw in (text or "").replace("\r", "").split("\n"):
        line = raw.strip()
        if not line:
            continue
        if re.match(r"^(?:[-—=*#]{2,}|【.*】$)", line):
            continue
        who, body = None, line
        for pat, tag in _SPEAKERS:
            m = pat.match(line)
            if m:
                who, body = tag, m.group(1)
                break
        if who == "u":
            if cur_agent:
                flush()
            cur_user.append(body.strip())
        elif who == "a":
            cur_agent.append(body.strip())
        else:
            (cur_agent if cur_user else cur_user).append(line)
    flush()
    return items


def judge_transcript(text, template="cs"):
    tpl = template if template in rules.TEMPLATES else "cs"
    pairs = parse_transcript(text)
    results = []
    for i, p in enumerate(pairs, 1):
        r = _judge(p["question"], p["answer"], p["context"], "", tpl)
        results.append({"idx": i, "question": p["question"], "answer": p["answer"],
                        "context": p["context"], "result": r})
    if not pairs:
        return {"items": [], "summary": None,
                "hint": "没识别到对话。请按「用户：…」「客服：…」逐行写，例如：\n用户：退货怎么操作？\n客服：请打开订单页点击申请退款。"}
    tot = [x["result"]["total"] for x in results]
    verdicts = [x["result"]["verdict"] for x in results]
    return {
        "items": results,
        "summary": {
            "count": len(results),
            "pass": verdicts.count("pass"),
            "review": verdicts.count("review"),
            "fail": verdicts.count("fail"),
            "avg_total": round(sum(tot) / len(tot), 1),
        },
        "hint": "",
    }
