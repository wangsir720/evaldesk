# 魔搭创空间（ModelScope Space）部署步骤

1. 用魔搭账号登录 https://www.modelscope.cn → 右上角「创空间」→ 新建创空间。
2. 类型选 **Docker**，端口填 `7860`，可见性选「公开」。
3. 把本仓库推到创空间仓库（或网页端上传）：根目录需含 `Dockerfile`、`README.md`、`app/`、`web/`、`requirements.txt`。
4. 在创空间的「环境变量」里加（可选）：
   - `EVALDESK_API_KEY`：模型 API Key（DeepSeek 或魔搭自己的免费额度 token）
   - `EVALDESK_BASE_URL`：默认 `https://api.deepseek.com/v1`
   - `EVALDESK_MODEL`：默认 `deepseek-chat`
5. 构建完成后访问「创空间地址」，首页点「载入示例数据」即可试。

说明：不配 Key 时只有规则通道（离线可用）；创空间的磁盘可能是临时的，长期留存请挂持久卷或迁到自己的服务器。
