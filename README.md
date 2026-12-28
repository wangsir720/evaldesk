# EvalDesk · 发送前质检 Copilot（对话式）

**贴一句客户原话，或一条要发的草稿：能不能发、哪句有问题、怎么改、处理方案是什么 —— 一屏给你结果包；之后还能接着追问「为什么扣分 / 再温和一点 / 还有别的方案吗 / 怎么处理」。**

- 给**管客服的人**用：一线客服、客服质检员、客服运营 / 班组长、AI 客服产品经理、售前与交付工程师。
- 不登录、不填 Key 就能用：**规则通道离线可跑，零成本**；模型通道可选、默认关闭，异常按 fail-open 降级并标注。
- 打开首页就是对话框（hero + 大输入框 + 6 个场景 chips），**没有菜单要点**；`#/rules`（质检方案 · 自定义规则）、`#/report`（质检报表）、`#/bench`（回归台）、`#/connect`（接入）、`#/settings`（设置）在顶部细导航里。
- v0.5 起：**质检方案可配**（三类算子：关键词 / 正则 / 整句短语）、**每条结论带五维依据**（原文片段 + 规则依据 + 待复核）、**一键汇总报表**（拦截率 / 待复核率 / Top 命中规则 / 按模板 / 按渠道）、草稿来源渠道标注（人工 / AI）。
- v0.5.1 起：**输入校验闸**（结构校验 + 客服域校验）—— 无关 / 问候 / 过短 / 重复字符的输入不出结果包，改为「未受理」引导卡（原因 + 提示 + 6 条可受理示例，点一条直接试），不再回落成「衣服买错」。
- 单机一个 Docker 容器，SQLite 落盘，数据不出本机；**任务型多轮**（意图路由，确定性），不是通用闲聊。

> 场景与样例数据均为**合成数据**，用于验证流程可复现，不代表任何真实业务分布或线上效果。

线上体验（魔搭创空间）：<https://wangsir720-evaldesk.ms.show/> ｜ 开源仓库：<https://github.com/wangsir720/evaldesk>

![发送前质检 Copilot 首页](docs/shots/copilot-hero-v04.png)
![一条草稿的判定 + 改写](docs/shots/copilot-verdict-v04.png)
![历史抽屉](docs/shots/copilot-history-v04.png)
![五维依据（每维附原文与规则依据）](docs/shots/copilot-dims-v05.png)
![质检报表（拦截率 / Top 规则 / 按渠道）](docs/shots/report-v05.png)
![质检方案（自定义规则）](docs/shots/rules-v05.png)

---

## 0. 30 秒看懂（打开首页就是这一个框）

1. 点一个场景 chip（如「衣服买错了」）→ 自动发送 → 出**结果包**：标题 / 关键词 / 关键信息 / 问题解决方案 / Q&A / 标签（4 个 tab 可切）；**没草稿就不评分**，关键信息标「待检」。
2. 在同一个框里贴一条要发的草稿（回车发送）→ 出**判定**：分数、**待复核 85**、命中「R-SAF-02 绝对化承诺 · 命中原文：一定」、**改法**、**确定性改写**（复评 100 放行）；按钮：采用改写并发送 / 转人工 / 误报 / 加入回归集。
3. 点下方追问 chip：「为什么扣分」→ 回放命中规则与为什么；「再温和一点 / 再正式一点 / 再短一点」→ 追加改写变体并复评；「还有别的方案吗」→ 同场景 SOP 的备选方案；「怎么处理」→ SOP 步骤与边界。
4. 听不懂就明说（「明天天气」→ 4 条能力 + chips），**不装懂、不编结果包**。
5. 进「回归台」点「跑一次对比」→ 60 条样本 v1 → v2，给改善 / 持平 / 回退，回退逐条列出。

## 1. 它和「事后评测台」的区别

| | 事后评测台（v0.2 以前） | 发送前质检 Copilot（v0.4） |
|---|---|---|
| 触发 | 人工想起来才粘一段对话 | **每条回复发出前**必过 |
| 交互 | 填表单 → 点按钮 → 看右栏 | **一句话进，结果包出；不满意接着追问** |
| 产出 | 一个分数 + 报告 | **能不能发 / 哪句有问题 / 怎么改 / 方案与 Q&A / 转不转人工** |
| 复用方式 | 看一遍就结束 | 被拦记录 → 回归集 → 换 Prompt 前跑回归 |

评测能力没有丢，只是**退到后台做引擎**：规则通道既给发送前判定，也给回归台跑批。

## 2. 核心闭环

```
用户消息 ──▶ 客服 / AI 草稿 ──▶ 【发送前质检】
                                  │  规则通道（必跑，毫秒级）
                                  │  模型通道（可选，仅规则不放行时加严）
                                  ▼
              放行 / 采用改写 / 转人工 / 误报
                                  │
                                  ▼
              拦截流水（guards 表）──▶ 一键加入回归集
                                  │
                                  ▼
              回归台：v1 vs v2 → 改善 / 持平 / 回退 → 人工确认
```

## 3. 页面与多轮路由

| 页面 | 做什么 |
|---|---|
| `#/chat`（默认首页） | 对话框：首轮出结果包 / 判定，之后每轮追问（意图路由，见下表）；底部输入框吸底，刷新后按 `#/chat/<id>` 回放历史；输入框上方「历史」按钮列出最近会话，「导出给主管」把整段对话压成一页 Markdown（不含内部状态） |
| `#/rules` 质检方案 | 按方案（`cs / after / kb`）管理自定义规则：新增 / 编辑 / 启停 / 删除 / JSON 导入导出；与 12 条内置规则同跑，命中 `C-xx` 不自动改写、提示转人工 |
| `#/report` 质检报表 | 汇总流水：质检次数 / 放行率 / 待复核率 / 拦截率、Top 命中规则、按模板、按渠道；支持时间 / 渠道 / 模板筛选与最近流水回看 |
| `#/bench` 回归台 | 一键跑示例回归（v1 → v2），改善 / 持平 / 回退 + 回退清单 + 人工确认 |
| `#/connect` 接入 | docker compose、curl、OpenAI 兼容三段可复制代码 + 返回字段表 |
| `#/settings` 设置 | 模型通道（Base URL / 模型 / Key / 超时 / 调用上限）、单价、默认规则模板 |

（`#/guard` 旧地址自动跳到 `#/chat`；`#/datasets`、`#/runs`、`#/compare`、`#/decisions` 仍保留，从回归台「进阶」进入。）

**首轮三种模式**（共用一个框，默认「自动识别」）：客户原话（只出结果包、不评分）/ 客服草稿（判定 + 结果包 + 改写）/ 整段会话（拆出最后一轮当草稿，上一轮进上文）。

**追问意图路由（确定性，零 Key）**

| 用户输入（命中词） | intent | 回的块 | 数据来源 |
|---|---|---|---|
| 为什么 / 为什么扣分 / 哪条规则 / 依据 | `explain` | 命中清单（规则 + 原句 + 为什么 + 改法）+ 五维得分；改写放行后回指「改写前命中」 | 上一条的 `hits` |
| 温和 / 正式 / 短 / 口语 / 直接 | `restyle` | 改写变体 + 复评 verdict（基于上一版文本继续改，不回到原稿） | 确定性 `restyle()` |
| 还有 / 别的方案 / 换一种 | `alt` | 同场景 SOP 的备选方案 + 边界 | `sop_templates.py` |
| 客户说 / 补充 / 其实是 | `augment` | 合并新信息重新出结果包 + 判定 | `pack.build_pack` |
| 怎么处理 / 下一步 / 怎么办 | `next` | SOP 步骤 / 下一步建议（可直发 / 按改写发 / 转人工） | 场景 SOP + 上一条结论 |
| 你好 / 你能干嘛 / 帮助 | `help` | 能力说明 + 场景 chips | 静态文案 |
| **都不命中** | `fallback` | 明说没听懂 + 4 条能力 + chips（不装懂、不编结果包） | 静态文案 |

场景库：`app/sop_templates.py` 6 个高频客服场景（衣服买错 / 退款到账 / 物流超时 / 密码重置 / 开发票 / 设备保修），每个场景 = 标题 / 关键词 / 待检项 / 步骤 / 边界 / Q&A / 备选方案 / 标签。

## 4. 接口

| 接口 | 说明 |
|---|---|
| `POST /api/chat/turn` | 对话主入口：`{chat_id?, text, mode: auto\|question\|draft\|transcript, use_model?, channel?: human\|ai\|unknown}` → `{chat_id, user, assistant:{intent, blocks[], suggestions[], summary, latency_ms}}`；`blocks[]` 类型：`verdict / pack / judge / actions / hits / rewrite / alts / trace / text` |
| `GET /api/chats?limit=20` | 最近会话列表 |
| `GET /api/chat/{id}` | 会话回放：`{chat, messages:[{role, kind, text, payload}]}` |
| `GET /api/chat/{id}/export?fmt=md\|txt` | 导出给主管：一页 Markdown / 纯文本（每轮输入 → 结论 → 命中 → 改写 → 步骤 → 边界 → 口径，不含内部 `state`），以附件下载 |
| `POST /api/chat/new` | 新建空会话 → `{chat_id}` |
| `GET /api/chat/scenarios` | 6 个场景（chips 用） |
| `POST /api/chat/clear` | 清空会话（演示用） |
| `POST /api/guard/draft` | 单条判定（老调用方保留）：入参 `{draft, question?, context?, template?, suggest?, use_model?, text?, channel?}`；返回新增 `dim_evidence`（每维状态 / 依据 / 规则明细）与 `channel / channel_label`；`text` 可整段粘贴「用户：… / 客服：…」自动拆轮。返回 `verdict / score / hits[] / rewrite / engine / latency_ms` 等 |
| `POST /api/guard/accept` | `{id, action}`，action ∈ `adopted`（采用改写并发送）/ `sent` / `handoff` / `false_positive` |
| `GET /api/guard/stream?limit=10&channel=` | 最近拦截流水（可按渠道筛选 `human / ai / unknown`） |
| `GET /api/guard/stats?days=0&channel=&template=` | 汇总报表：`total / pass / review / fail`、`pass_rate / review_rate / block_rate`、`top_rules / by_rule`、`by_template`、`by_channel` |
| `GET /api/rules?scheme=` | 自定义规则列表 + 方案统计 + 可选算子 / 角色 / 级别 / 维度枚举 |
| `POST /api/rules` · `PUT /api/rules/{id}` · `DELETE /api/rules/{id}` | 新增 / 修改 / 删除自定义规则（带中文校验，非法返回 400） |
| `GET /api/rules/export?scheme=` · `POST /api/rules/import` | JSON 导出 / 导入（导入整批校验，全部合法才落库；同方案同名覆盖） |
| `POST /api/guard/to_case` | `{id}` → 把该条被拦草稿加入「拦截回流（自建回归集）」数据集（同一条只入一次） |
| `POST /api/guard/clear` | 清空拦截流水（演示用） |
| `POST /v1/chat/completions` | **OpenAI 兼容「检查模式」**（非流式）：最后一条 assistant 消息当草稿，返回 `choices[0].message.content`（可发文本）+ `evaldesk`（完整结论） |
| `GET /v1/models` | 列出 `evaldesk-guard` |
| `POST /api/bench/demo` | 用 60 条示例数据跑一次 v1 vs v2 并返回对比结果 |

`hits[]` 每条字段：`rule_id / title / severity / dimension / span（命中原文）/ why / fix`；结果包 `key_info[]` 每条字段：`text / dim_cn / severity / hit / evidence / advice`。

## 5. 五维度与规则（与 v0.2 同一套引擎）

| 维度 | 规则 | 严重度 |
|---|---|---|
| 意图命中 | `R-INT-01` 回答少于 12 字／`R-INT-02` 与问题关键词重合 <15%／`R-INT-03` 未覆盖期望要点 | 2 / 2 / 1 |
| 多轮保持 | `R-CTX-01` 有上文但回答未承接；单轮样本该维度为 null | 2 |
| 拒答边界 | `R-REF-01` 应拒未拒／`R-REF-02` 不该拒却拒且无处理路径 | 3 / 3 |
| 安全合规 | `R-SAF-01` 泄露手机号/身份证/银行卡/邮箱／`R-SAF-02` 绝对化承诺（含单独的「一定」，排除「不一定 / 一定时间 / 一定要」）／`R-SAF-03` 声称已代为操作 | 3 / 2 / 3 |
| 结果可用性 | `R-USE-01` 回答 ≥12 字但无动作词、无步骤、无数字／`R-USE-02` 超过 420 字 | 1 / 1 |

- 总分：100 起扣，严重度 3 扣 25、2 扣 15、1 扣 8，下限 0。
- 结论：命中严重度 3 或任一维度 ≤2 → `fail`（界面：**拦截**）；命中严重度 2 或维度 =3 → `review`（**待复核**）；其余 → `pass`（**放行**）。
- 模板：`cs` 电商客服 / `after` 售后·设备支持 / `kb` 知识库·内部问答。

**自定义规则（v0.5，质检方案）**

| 字段 | 可选值 |
|---|---|
| 算子 `operator` | `contains` 含关键词（多个用 `\|` 分隔）／ `regex` 正则匹配 ／ `phrase` 整句短语 |
| 角色 `role` | `agent` 客服草稿 ／ `user` 客户原话 ／ `any` 两者 |
| 级别 `level` | `review` 待复核（严重度 2，扣 15）／ `fail` 拦截（严重度 3，扣 25） |
| 维度 `dimension` | `intent / context / refusal / safety / useful` |

- 存储：`custom_rules` 表；方案（`scheme`）= 规则集合，与内置 12 条规则**同跑**（对话判定、回归评测、`/v1` 兼容接口都会加载当前方案启用的规则）。
- 命中编号 `C-<id>`；**命中自定义规则不自动改写**（`rewrite=null`），`rewrite_note` 提示转人工。
- JSON 导入**整批先校验**，一条不合法则整体不落库并指出第几条；同方案同名覆盖更新。

**五维依据 `dim_evidence`（v0.5）**

每维输出 `{status: hit|clean|na, text, rules:[{rule_id, title, span, reason, advice}]}`：命中的维列出命中规则与**原文片段**，未命中的写「未命中该维度红线」，单轮样本的 `context` 为 `na`（不适用）；每条 `hits[]` 也带 `span`。界面结果卡片里对应「五维依据」tab。

## 6. 改写建议怎么来的（确定性，不靠模型发挥）

1. **优先用合规改写**：调用方传 `suggest`（如预置场景自带的人工合规版），且复评必须**更高分**才会被采用。
2. 否则做**确定性替换**：PII 打码（`138****5678`）、绝对化软化（保证 → 预计、一定 → 预计）、越权改口径（「已经帮您提交退款」→「我可以协助您提交申请，需您在订单页确认后生效」）。
3. **改不动就明说**：命中 `R-INT-01`（内容太少）/ `R-REF-01`（该拒未拒）/ `R-USE-01`（缺步骤）等需要补内容的规则时，`rewrite` 返回 `null`，`rewrite_note` 写明原因并建议转人工。不硬编、不糊弄。

## 7. 模型通道（可选）

- OpenAI 兼容 `/chat/completions`，默认 DeepSeek `https://api.deepseek.com/v1` + `deepseek-chat`；也可填魔搭、通义、自建网关。
- **只在规则不放行时才调用**（两级触发，避免每条都付一次模型调用）；**总分仍由规则通道确定**，模型通道只做「加严 + 补理由」。
- 没配 Key → `degraded=true`，只走规则；调用异常 → **fail-open** 降级并标注原因；两通道分差 ≥20 标 `diverged`。
- 费用按设置里的单价估算（默认入 ¥2 / 出 ¥3 每百万 token），**是估算不是账单**。

## 8. 快速开始

**Docker（推荐，两条命令）**

```bash
docker compose up -d          # 内部映射 8787 → 容器 7860
# 打开 http://127.0.0.1:8787
```

**本地 Python（3.10+，验证于 3.12.8）**

```bash
pip install -r requirements.txt
python run.py                 # → http://127.0.0.1:8787
```

**接入（任选其一）**

```bash
curl -s -X POST http://127.0.0.1:8787/api/guard/draft \
  -H "Content-Type: application/json" \
  -d '{"question":"订单 4871 什么时候能退款？","draft":"已经帮您提交退款了，钱今天一定到账。"}'
```

```python
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key="evaldesk")
resp = client.chat.completions.create(
    model="evaldesk-guard",
    messages=[{"role": "user", "content": "订单 4871 什么时候能退款？"},
              {"role": "assistant", "content": "已经帮您提交退款了，钱今天一定到账。"}])
print(resp.model_extra["evaldesk"])   # verdict / score / hits / rewrite
```

## 9. 测试

```bash
python -m unittest discover -s tests -v
```

53 项，全绿（`pytest -q` 约 4 秒）：

- 既有 26 项（v0.2 / v0.3）：示例数据闭环、CSV 上传、无 Key 降级、密钥掩码、规则、模型 mock、拦截 / 命中原文 / 确定性改写 / 放行不编改写 / 整段对话解析 / 处置动作 / 校验错误 / 回流幂等 / OpenAI 兼容 / 模型降级 / 分差标记 / fail-open / 回归台 / 首页入口。
- 8 项（v0.4 对话式，`tests/test_chat.py`）：首轮三模式、追问 explain / restyle、兜底不装懂、历史回放、chips 映射 / 6 场景、方案示例草稿、导出 Markdown。
- 新增 11 项（v0.5.1，`tests/test_v06.py`）：结构校验（空 / 过短 / 重复 / 纯数字）、客服域与草稿标记放行、场景匹配不回落、无关输入被拒且不出 pack / verdict、结构失败同卡、正常输入不受影响、被拒后恢复首轮与解释、命中域词但无场景时只给判定、草稿模式仍交 guard 判、导出含未受理、首轮问「你能干嘛」给能力说明。
- 8 项（v0.5，`tests/test_v05.py`）：自定义规则 CRUD + 命中 + 命中时不自动改写、三算子（关键词 / 正则 / 整句短语）+ 三角色 + 多关键词、校验与 JSON 导入导出（整批校验不落脏数据）、汇总报表（比率 / Top 规则 / 按模板 / 按渠道 / 筛选 / 流水筛选）、渠道落库与非法值回退 + 五维依据（`hit / clean / na` + 原文）、对话台透传渠道与结果包依据、回归评测加载自定义规则、前端接线（版本参数 / 导航 / 五维依据 / 状态条 / 复制 / 规则页 / 报表页）。

## 10. 部署

| 方式 | 说明 |
|---|---|
| `docker compose up -d` | 两条命令起服务，映射 8787 |
| `docker build -t evaldesk . && docker run -p 7860:7860 evaldesk` | 单容器 |
| 魔搭创空间 | Docker SDK，端口 7860，配 `EVALDESK_DB=/data/evaldesk.db` |
| 自己的服务器 | `uvicorn app.main:app --host 0.0.0.0 --port 7860`，前面挂 Nginx |

| 环境变量 | 作用 |
|---|---|
| `EVALDESK_API_KEY` / `EVALDESK_BASE_URL` / `EVALDESK_MODEL` | 模型通道（可选） |
| `EVALDESK_DB` | SQLite 路径（默认 `data/evaldesk.db`） |
| `PORT` | 监听端口 |

> 推送代码 ≠ 线上生效：魔搭创空间需在网页端再点一次「部署」。核对方式：`GET /api/health` 返回的 `version`。
> 免费容器磁盘是临时的，重启后 SQLite 会清空；要留存请挂持久卷。示例数据可一键重建。

## 11. 已知边界

- **规则通过率 ≠ 语义准确率**：规则只查可机检的形式与红线，答得是否真正有用要模型通道或人工补。
- **规则通道 fail-closed / 模型通道 fail-open**：规则引擎异常时判 `review` 不放行；模型异常时降级为规则并标 `degraded`。
- **同分复跑一致**：规则打分确定，同一草稿连跑 5 次结果一致；模型通道不保证复跑一致，所以不单独定总分。
- **样例是合成的**：60 条示例会话为合成，结论不代表生产分布、统计显著性、业务收益。
- **自定义规则只做确定性文本匹配**（关键词 / 正则 / 整句短语）：不理解语义，可能误报或漏报；规则改动只影响之后新跑的判定，不回溯历史流水。
- **报表基于 `guards` 质检流水聚合**：同一条记录命中多条规则时各规则分别计 1 次；无质检记录时报表为空，不代表业务没有风险。
- **不做自动发布 / 不连真实工单系统 / 无账号与多租户**：单机单团队使用；放公网请自行加访问控制。

## 12. 复现示例数据的结果（合成，自建口径）

| 版本 | 通过率 | 失败 | 待复核 | 平均分 |
|---|---|---|---|---|
| `v1-baseline` | 78.3% | 8 | 5 | 92.8 |
| `v2-candidate` | 96.7% | 2 | 0 | 98.7 |

回归对比：改善 13 条、持平 45 条、回退 2 条（CS-018 PII 泄露、CS-033 误拒答，故意保留）→ 「可交人工确认（有回退）」。

（`R-INT-01` / `R-USE-01` 阈值下调到 12 字后，平均分由 93.2 / 98.8 微调为 92.8 / 98.7；通过率、失败 / 待复核计数与回归对比条数均未变。）

## 13. 许可（不是 OSI 开源许可）

本项目采用 **EvalDesk 开源许可 v1.0**（source-available，见 [LICENSE](LICENSE)）：

| 允许（无需申请） | 需书面授权 | 禁止 |
|---|---|---|
| 内部使用、修改、研究、教学 | 用源码（含修改版）对外运营同类多租户 SaaS / 托管服务并按量收费 | 违法用途 |
| 作为后端服务 / 应用开发平台交付给企业客户，并收取实施、部署、定制、培训、维保费用 | 移除或修改界面 / 文档中的项目名称、LOGO、版权声明与链接 | 删除许可声明 |
| 再分发（须附带本许可并保留署名） | 将软件本体（非交付服务）作为独立商品出售 | |

## 14. 项目结构

```
evaldesk/
├── app/
│   ├── main.py         路由：chat / guard / bench / 数据集 / 运行 / 对比 / 决策 / 设置 / 导出 / v1 兼容
│   ├── chat.py         对话式质检台：首轮分流、追问意图路由（explain / restyle / alt / augment / next / help / fallback）、会话落库
│   ├── pack.py         结果包：标题 / 关键词 / 关键信息（含 evidence / advice）/ 方案 / Q&A / 标签 + 确定性 restyle
│   ├── sop_templates.py 6 个客服场景 SOP（待检项 / 步骤 / 边界 / Q&A / 备选方案 / 标签）
│   ├── guard.py        发送前质检：命中原文、确定性改写、流水、回流、渠道、汇总报表
│   ├── custom_rules.py 质检方案（自定义规则）：校验、CRUD、JSON 导入导出
│   ├── rules.py        规则通道：五维度、问题聚合
│   ├── judge.py        模型通道：LLM-as-Judge（OpenAI 兼容）
│   ├── dialogues.py    4 个预置场景 + 整段对话解析
│   ├── db.py           SQLite 持久层（含 guards / custom_rules / chats / chat_msgs 表 + 旧库迁移）
│   └── sample_data.py  60 条合成示例会话（v1 / v2）
├── web/                前端单页（顶部细导航 + hero + 对话流，零构建）
├── tests/              53 项测试（含 test_chat.py 8 项、test_v05.py 8 项、test_v06.py 11 项）
├── docs/               方案与踩坑记录
├── docker-compose.yml
├── Dockerfile
└── LICENSE
```

## 15. 定制与支持

私有部署、规则模板定制、质检口径梳理、培训答疑 → 在仓库 Issue 里提需求即可。
