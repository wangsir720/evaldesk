"""输入校验闸（v0.5.1）：把「格式不成立 / 不在客服受理范围」的输入挡在结果包之前。

仿表单校验的两层，顺序固定、全确定性、零依赖：
1. 结构校验（硬规则）：只有标点、过短、单字重复、纯数字 → 直接拒，并说清哪一项不成立；
2. 语义域校验：命中客服域词 / 客服草稿标记 / 会话标记 → 放行；
   否则判为问候或无关，返回「原因 + 提示 + 可受理示例」，不出结果包（不编场景）。

口径：校验只决定「受不受理」，不打分；判定与打分仍由 guard 负责。
"""
import re

# 客服草稿标记（与 chat._classify 共用，避免两处各写一份）
DRAFT_MARK = re.compile(r"帮您|为您|已帮|这边|亲，|亲,|会给您|麻烦您|请打开|请点击|请提供|请确认|我们已经")
TRANSCRIPT_MARK = re.compile(r"用户[：:]")

# 客服域词：只收业务对象与动作，不收「申请 / 进度 / 规则」这类到处都能用的泛词
_DOMAIN = (
    # 订单与售后
    "订单", "退款", "退货", "换货", "退换", "售后", "差价", "价保", "运费", "签收",
    "物流", "快递", "发货", "补发", "赔付", "催件", "工单", "投诉", "发票", "开票",
    "税号", "抬头", "专票", "普票", "保修", "维修", "寄修", "设备", "故障", "序列号",
    "开不了机", "换新", "配件", "质保", "到账", "审核", "客服", "人工",
    # 商品与交易
    "商品", "衣服", "尺码", "颜色", "质量", "包装", "破损", "少件", "漏发", "发错",
    "买错", "不合适", "穿不了", "降价", "优惠", "优惠券", "满减", "赠品", "缺货",
    "预售", "库存", "下单", "购物车", "商家", "店铺", "会员", "积分",
    # 账号与支付
    "密码", "账号", "登录", "验证码", "注册", "绑定", "手机号", "实名", "注销", "权限",
    "支付", "付款", "扣款", "分期", "银行卡", "支付宝", "余额", "账单", "手续费",
)

# 英文客服词（按词边界匹配，避免 "order" 命中 "border"）
_EN = re.compile(
    r"\b(order|refund|return|exchange|shipping|delivery|parcel|courier|package|tracking|"
    r"invoice|receipt|password|account|warranty|repair|billing|subscription|payment|cancel)\b", re.I)

# 问候 / 闲聊 / 与客服无关的常见说法
_GREET = re.compile(
    r"(你好|您好|在吗|在不在|在干嘛|干嘛呢|你是谁|你叫什么|吃了吗|几点了|天气|谢谢|多谢|"
    r"哈哈|嘿嘿|早上好|晚上好|晚安|今天星期几|hello|^hi\b)", re.I)

# 结构校验用：去空白与标点后剩下的「实义字符」
_PUNCT = re.compile(
    r"[\s\u3000，。、！？!?,.;:；：'\"“”‘’（）()\[\]【】<>《》…~—\-_/\\|@#$%^&*+=`·]+")

# 可受理示例（直接取场景模板的示例句，保证和下面的 chips 一致）
def _examples():
    from . import sop_templates
    return [s["sample"] for s in sop_templates.SCENARIOS]


def _fail(code, title, message, hints):
    return {"ok": False, "code": code, "title": title, "message": message,
            "hints": list(hints), "examples": _examples()}


def check_input(text, mode="auto"):
    """返回 {ok: True, code: "ok", hits: [...]} 或 {ok: False, code, title, message, hints, examples}。"""
    t = (text or "").strip()
    content = _PUNCT.sub("", t)

    # ---- 1 结构校验
    if not content:
        return _fail("empty", "输入为空",
                     "没有收到可判定的内容：请贴一句客户原话，或一条要发出去的客服草稿。",
                     ["只发空格、标点或换行不算内容"])
    if len(content) < 2:
        return _fail("too_short", "内容太短，判不了",
                     "至少给一句完整的话（2 个字以上），规则才拿得到可判定的句子。",
                     ["客户原话可以很短，但要能看出诉求：如「退款没到」"])
    if len(set(content)) == 1:
        return _fail("repeat", "这句是重复字符",
                     "「%s」这类重复字符里既没有诉求，也没有草稿内容，不出结果包。" % content[:8],
                     ["换成一句完整的话，或点下面的示例"])
    if content.isdigit():
        return _fail("no_text", "只有数字，看不出是什么",
                     "数字串分不清是客户问题还是客服草稿，先补一句文字说明。",
                     ["如「订单 20261008 显示已签收，但我没收到」"])

    # ---- 2 显式模式 / 显式标记：用户自己说是草稿或整段会话，直接放行，交给 guard 判
    if mode in ("draft", "transcript"):
        return {"ok": True, "code": "ok", "hits": [], "by": "mode:" + mode}
    if TRANSCRIPT_MARK.search(t) or DRAFT_MARK.search(t):
        return {"ok": True, "code": "ok", "hits": [], "by": "mark"}

    # ---- 3 语义域校验
    hits = [w for w in _DOMAIN if w in t]
    en = _EN.findall(t)
    if hits or en:
        return {"ok": True, "code": "ok", "hits": hits + [x.lower() for x in en], "by": "domain"}

    if _GREET.search(t):
        return _fail("greeting", "这句是问候 / 闲聊，不是客服会话",
                     "EvalDesk 只受理两类输入：客户的问题，或客服要发出去的草稿。这句话里没有订单 / 退款 / 物流 / 发票 / 账号 / 设备这类诉求，所以没有生成结果包 —— 不给你编一个场景。",
                     ["如果是客户先打招呼，把诉求补上：「你好，我的订单还没发货」",
                      "如果是客服要发的草稿，切到「客服草稿」再发"])
    return _fail("off_topic", "这句和客服质检对不上",
                 "没有识别到客服诉求（订单 / 退款 / 退换 / 物流 / 发票 / 账号 / 设备…），也没有客服草稿特征，所以没有生成结果包 —— 不给你编一个场景。",
                 ["补一句业务诉求，或直接点下面的示例",
                  "整段对话请用「用户：… / 客服：…」的格式贴进来"])
