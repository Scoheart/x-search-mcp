# X Search MCP

用 Grok 搜索 X 的公开帖子，核对来源，并观察新证据。

## 安装与接入

需要 Node.js 22.19+。默认使用 MCP 2026-07-28，网关兼容模式另支持 2025-11-25。

```sh
npm install -g @scoheart/x-search-mcp
```

支持新版协议的本地客户端可以用 [stdio 配置](./examples/mcp.json)。Codex 0.172.0 通过回环 HTTP 接入，打开 `mcp_2026_07_28`。服务与 Codex 使用同一份 HTTP Bearer。

```sh
export X_SEARCH_HTTP_TOKEN="$(openssl rand -hex 32)"
x-search-mcp http --interactive-login
```

[Codex 配置](./examples/codex.toml) · [多人 HTTP 部署](./docs/multi-user.md)

## 通过 MCP 网关接入

网关上游使用旧版 SDK 时，在独立端口启动 Streamable HTTP：

```sh
X_SEARCH_AUTH_MODE=oauth X_SEARCH_LOG=off x-search-mcp http --gateway --port 8750 --token-file /path/to/private-mcp-token
```

仅在运行此服务的主机上完成 Grok 登录。网关使用独立 Bearer 凭据引用、`http://127.0.0.1:8750/mcp` 和 `x_search` 白名单。回环地址仅限相同网络命名空间；异机应使用经批准的私网或 HTTPS 入口，不要直接开放监听端口。所有调用共用一个账号，只授权个人工作区。

多人版可用 `x-search-mcp-hosted --gateway`，继续使用现有 MCP OAuth 和用户独立的 xAI API Key，不共用个人版的 Grok 登录。

个人兼容模式采用无状态 HTTP，不提供预览资源、交互登录或 Events。遇到上游 429 不在请求内重试，同一监听器按 `Retry-After` 共享冷却时间（缺省 30 秒），返回 `retry_after_ms`，不缓存查询或结果。默认搜索总预算 `X_SEARCH_DEADLINE_MS=90000`，建议网关调用预算 105 秒、客户端至少 120 秒。若网关只能等待 30 秒，可把搜索预算调为 25000 毫秒。

### 在网关中管理 Grok 登录

个人版 `--gateway` + `X_SEARCH_AUTH_MODE=oauth` 可设置 `X_SEARCH_DEVICE_TOKEN_FILE`，指向独立管理密钥文件（32–256 个 Base64URL 字符）。不设置时管理接口关闭。网关后端在私网访问 `<MCP 路径>/device-auth`，不要将该接口公开或把密钥交给浏览器。普通搜索凭据不能发起或解除授权。

在网关点击「开始授权」，核对短码后到 xAI 确认，返回网关等待授权完成。关闭弹窗不取消登录；取消或拒绝重新授权不影响已有登录。解除授权仅移除此实例的登录。

## 凭证配置

| 方式 | 用法 |
| --- | --- |
| xAI API | 用 `XAI_API_KEY_FILE` 指向私有密钥文件，或设置 `XAI_API_KEY` |
| Grok 订阅 | 运行 `x-search-mcp auth login`，或在支持表单 elicitation 的宿主里确认登录 |
| 多人 HTTP | 先登录 MCP 服务，再在 `/settings` 绑定自己的 xAI API key |

`X_SEARCH_AUTH_MODE` 默认为 `auto`，优先使用已配置的 API key。用 `oauth` 显式选择订阅。用 `x-search-mcp auth status` 查看状态，用 `auth logout` 清除本机登录。

### 在 agent 内完成 Grok 设备授权

客户端确认后，`x_search` 返回 `authorization_pending`、验证链接和短码。打开 Grok 核对账号和短码，批准后重试搜索。

## 工具参数规范（x_search）

| 参数 | 用法 |
| --- | --- |
| `query` | 检索语句，必填 |
| `allowed_x_handles` / `excluded_x_handles` | 互斥，各最多 10 个账号 |
| `from_date` / `to_date` | YYYY-MM-DD，包含起始日，截止日不包含 |
| `enable_image_understanding` / `enable_video_understanding` | 可选媒体分析 |
| `detail` | 默认 `concise`，设为 `detailed` 可取更长回答和更多证据 |

`structuredContent` 返回 `answer`、去重的 `sources[]`、用量和耗时。`search_execution` 根据 xAI 的调用记录和用量标记为 `observed` 或 `unknown`。`complete` 要求同时观测到搜索执行和 X 帖子来源，`partial` 表示上游结果不完整，`unverified` 表示证据不足。按 `post_id` 和链接核对来源，`truncated` 表示本地截断。

## 运行配置

- 搜索默认总时限 90 秒，上游响应上限 2 MiB。参数见 [环境变量示例](https://github.com/Scoheart/x-search-mcp/blob/main/.env.example)。
- 个人日志默认只记录耗时和计数。运行 `x-search-mcp logs` 查看，设 `X_SEARCH_LOG=debug` 开启限量调试数据。
- `x-search-mcp http --help` 查看监听、访问凭据和主机限制选项。交互登录和 Events 面向个人回环监听器。

[引用审阅和证据观察](./docs/events-and-apps.md)
