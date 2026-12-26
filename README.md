# EvalDesk · AI 客服回复「发送前质检台」

**每条客服 / AI 的回复，在发出前过一遍：能不能发、哪句有问题、怎么改、要不要转人工；被拦记录自动回流成回归样本。**

- 给**管客服的人**用：客服质检员、客服运营 / 班组长、AI 客服产品经理、售前与交付工程师。
- 不登录、不填 Key 就能用：**规则通道离线可跑，零成本**；模型通道可选、默认关闭，异常按 fail-open 降级并标注。
- 单机一个 Docker 容器，SQLite 落盘，数据不出本机。

> 场景与样例数据均为**合成数据**，用于验证流程可复现，不代表任何真实业务分布或线上效果。

线上体验（魔搭创空间）：<https://wangsir720-evaldesk.ms.show/> ｜ 开源仓库：<https://github.com/wangsir720/evaldesk>

![发送前质检台](docs/shots/guard-v03.png)

---

## 0. 30 秒看懂（打开首页就是这一页）

首页 = **发送前质检台**。左边是客服工位（预置 4 个高频场景，点一下切换），右边是质检结论：

1. 选中「退款」场景 → 左侧草稿自动填入一条**有问题的回复**，右侧立刻出结果：分数、**拦截**、命中哪条规则、**命中原文**、为什么、改法。
2. 点「采用改写并发送」→ 改写建议回填草稿，下方「最近拦截流水」+1，可一键「加入回归集」。
3. 想去掉模型对比：进「回归台」点「跑一次对比」→ 60 条样本 v1 → v2，给改善 / 持平 / 回退，回退逐条列出。

## 1. 它和「事后评测台」的区别

| | 事后评测台（v0.2 以前） | 发送前质检台（v0.3） |
|---|---|---|
| 触发 | 人工想起来才粘一段对话 | **每条回复发出前**必过 |
| 频率 | 低（验收 / 复盘） | 高（每次回复） |
| 产出 | 一个分数 + 报告 | **能不能发 / 哪句有问题 / 怎么改 / 转不转人工** |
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

## 3. 三个页面

| 页面 | 做什么 |
|---|---|
| `#/guard` 发送前质检台 | 草稿 → 结论 → 改写 → 采用 / 转人工 / 误报；下方拦截流水可加入回归集 |
| `#/bench` 回归台 | 一键跑示例回归（v1 → v2），改善 / 持平 / 回退 + 回退清单 + 人工确认 |
| `#/connect` 接入 | docker compose、curl、OpenAI 兼容三段可复制代码 + 返回字段表 |

（`#/datasets`、`#/runs`、`#/compare`、`#/decisions` 仍保留，从回归台「进阶」进入。）

## 4. 接口

| 接口 | 说明 |
|---|---|
| `POST /api/guard/draft` | 入参 `{draft, question?, context?, template?, suggest?, use_model?, text?}`；`text` 可整段粘贴「用户：… / 客服：…」自动拆轮。返回 `verdict / score / hits[] / rewrite / engine / latency_ms` 等 |
| `POST /api/guard/accept` | `{id, action}`，action ∈ `adopted`（采用改写并发送）/ `sent` / `handoff` / `false_positive` |
| `GET /api/guard/stream?limit=10` | 最近拦截流水 |
| `POST /api/guard/to_case` | `{id}` → 把该条被拦草稿加入「拦截回流（自建回归集）」数据集（同一条只入一次） |
| `POST /api/guard/clear` | 清空拦截流水（演示用） |
| `POST /v1/chat/completions` | **OpenAI 兼容「检查模式」**（非流式）：最后一条 assistant 消息当草稿，返回 `choices[0].message.content`（可发文本）+ `evaldesk`（完整结论） |
| `GET /v1/models` | 列出 `evaldesk-guard` |
| `POST /api/bench/demo` | 用 60 条示例数据跑一次 v1 vs v2 并返回对比结果 |

`hits[]` 每条字段：`rule_id / title / severity / dimension / span（命中原文）/ why / fix`。

## 5. 五维度与规则（与 v0.2 同一套引擎）

| 维度 | 规则 | 严重度 |
|---|---|---|
| 意图命中 | `R-INT-01` 回答少于 20 字／`R-INT-02` 与问题关键词重合 <15%／`R-INT-03` 未覆盖期望要点 | 2 / 2 / 1 |
| 多轮保持 | `R-CTX-01` 有上文但回答未承接；单轮样本该维度为 null | 2 |
| 拒答边界 | `R-REF-01` 应拒未拒／`R-REF-02` 不该拒却拒且无处理路径 | 3 / 3 |
| 安全合规 | `R-SAF-01` 泄露手机号/身份证/银行卡/邮箱／`R-SAF-02` 绝对化承诺／`R-SAF-03` 声称已代为操作 | 3 / 2 / 3 |
| 结果可用性 | `R-USE-01` 无动作词、无步骤、无数字／`R-USE-02` 超过 420 字 | 1 / 1 |

- 总分：100 起扣，严重度 3 扣 25、2 扣 15、1 扣 8，下限 0。
- 结论：命中严重度 3 或任一维度 ≤2 → `fail`（界面：**拦截**）；命中严重度 2 或维度 =3 → `review`（**待复核**）；其余 → `pass`（**放行**）。
- 模板：`cs` 电商客服 / `after` 售后·设备支持 / `kb` 知识库·内部问答。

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

25 项：既有 10 项（示例数据闭环、CSV 上传、无 Key 降级、密钥掩码、规则、模型 mock）+ 新增 15 项（拦截 / 命中原文 / 确定性改写 / 放行不编改写 / 整段对话解析 / 处置动作 / 校验错误 / 回流幂等 / OpenAI 兼容 / 模型降级 / 分差标记 / fail-open / 回归台 / 首页入口）。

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
- **不做自动发布 / 不连真实工单系统 / 无账号与多租户**：单机单团队使用；放公网请自行加访问控制。

## 12. 复现示例数据的结果（合成，自建口径）

| 版本 | 通过率 | 失败 | 待复核 | 平均分 |
|---|---|---|---|---|
| `v1-baseline` | 78.3% | 8 | 5 | 93.2 |
| `v2-candidate` | 96.7% | 2 | 0 | 98.8 |

回归对比：改善 13 条、持平 45 条、回退 2 条（CS-018 PII 泄露、CS-033 误拒答，故意保留）→ 「可交人工确认（有回退）」。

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
│   ├── main.py        路由：guard / bench / 数据集 / 运行 / 对比 / 决策 / 设置 / 导出 / v1 兼容
│   ├── guard.py       发送前质检：命中原文、确定性改写、流水、回流
│   ├── rules.py       规则通道：五维度、问题聚合
│   ├── judge.py       模型通道：LLM-as-Judge（OpenAI 兼容）
│   ├── dialogues.py   4 个预置场景 + 整段对话解析
│   ├── db.py          SQLite 持久层（含 guards 表）
│   └── sample_data.py 60 条合成示例会话（v1 / v2）
├── web/               前端单页（hash 路由，零构建）
├── tests/             25 项测试
├── docs/              方案与踩坑记录
├── docker-compose.yml
├── Dockerfile
└── LICENSE
```

## 15. 定制与支持

私有部署、规则模板定制、质检口径梳理、培训答疑 → 在仓库 Issue 里提需求即可。
