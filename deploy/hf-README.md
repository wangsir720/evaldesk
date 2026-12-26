---
title: EvalDesk
emoji: 🧪
colorFrom: blue
colorTo: indigo
sdk: docker
app_port: 7860
pinned: false
---

# EvalDesk · AI 客服对话质检与评测平台

Hugging Face Spaces 部署说明：把本仓库内容（含根目录 `Dockerfile`）推到 Space 仓库即可，端口 7860。
模型通道需在 Space 的 Settings → Variables and secrets 里加 `EVALDESK_API_KEY`（以及可选的 `EVALDESK_BASE_URL`、`EVALDESK_MODEL`）。
不配 Key 也能跑：规则通道离线可用，模型通道会自动降级并在报告里标注。
注意：免费 Space 的磁盘是临时的，重启后 SQLite 数据会清空；示例数据可在首页一键重建。
