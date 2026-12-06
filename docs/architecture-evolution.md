# X Search MCP 架构演进

2026-11-30 的历史设计。当前版本见 [架构说明](./design.md)。

## 从现有调用路径出发

这个服务的主要任务是让 agent 搜索 X、判断回答是否有来源，并在凭据缺失时引导用户恢复。MCP 的 stdio 与 Streamable HTTP 传输承载同样的工具语义。HTTP MCP 授权涉及客户端发现和验证资源服务器凭据。stdio 的 Grok 设备流程授权的是服务端调用 xAI 的能力。两层授权各有自己的使用者和凭据生命周期 [1], [2]。

| 入口 | MCP 客户端访问 | 服务调用 xAI | 对外工具 |
| --- | --- | --- | --- |
| 本地 stdio | 客户端启动子进程 | 本机 xAI API key 或 Grok OAuth | `x_search`、`x_search_login`、`x_search_auth_status` |
| 单账号 HTTP | 部署者预配的服务 bearer | 部署环境的 xAI API key 或 Grok OAuth | `x_search` |
| 多用户 HTTP | 验证 MCP 资源、scope 和受邀身份 | 该身份在设置页绑定的 xAI API key | `x_search` |

多用户部署已经提供受保护资源元数据、身份校验和每用户密钥绑定 [见部署文档](./multi-user.md)。单账号 HTTP 的 bearer 需要部署者给客户端配置。stdio 下，搜索返回 `AUTH_REQUIRED` 后，agent 说明需要 Grok 登录，取得用户同意后通过 `confirmed: true` 开始设备授权。用户在 xAI 页面核对账号和短码并批准，agent 再查状态并重试。

## 优先级与方案选择

| 优先级 | 当前实现中的问题 | 本轮验收条件 |
| --- | --- | --- |
| P0 | `src/server.ts` 通过设置页 URL 和独立的布尔参数组合能力。原来的 MCP 参数对象会丢弃未知字段；调用者提交 `auth_mode` 时，多用户服务可能静默忽略。 | 三个入口选择固定的工具集合。多用户请求的 `auth_mode` 明确报错，且调用不到搜索处理器。搜索和登录响应在工具发现时有结构化契约。 |
| P0 | `src/search.ts` 在首个回答片段后停止提取正文，将通用工具调用当作 X Search 的观测证据，遇到格式异常的节点也可能中止。 | 从真实 Responses 形状的测试夹具收集完整回答、稳定去重来源，并按明确的 X Search 调用证据标注 `search_execution`。上游失败使用可公开的错误信息。 |
| P0 | 本地日志里的查询和部分错误字段绕过了已有脱敏。自定义路径可能指向已有目录，OAuth 刷新和日志写入会改动其权限。 | 文件以私有权限写入，已有目录保留原权限。请求、响应、查询副本及错误信息都对识别到的凭据做脱敏。 |
| P1 | 源码测试与手工 `npm pack` 之间缺少消费者入口的稳定回归。 | 从 tarball 安装到干净目录，使用 SDK 实际启动 bin 并验证工具发现、未登录状态和认证引导。再用独立 Codex 连接验证工具发现。 |

单独补 `outputSchema` 能提前描述返回字段，但无法修复片段丢失和传输配置的歧义。把三类运行方式拆成独立服务则会增加依赖、发布与回归成本。保留一个包和两个标准传输，在工具定义、凭据生命周期、上游响应解析和包入口处建立可验证的边界。

## 工具契约与装配

MCP 支持通过 `outputSchema` 描述结构化结果，声明后服务端必须产出符合契约的数据。并行提供 JSON 文本可兼容只读取 `content` 的客户端。参数校验和上游失败属于 agent 可以处理的工具错误 [3], [4]。

- 以 `src/search-input.ts` 定义搜索的共享输入。HTTP 多用户入口使用只含搜索参数的严格对象，本地和单账号 HTTP 增加 `auth_mode`。以现有规则校验真实日期、区间、用户名和查询长度。错误发生在查找凭据和发请求之前。
- 用 `src/tool-contract.ts` 定义成功搜索、可恢复失败、设备登录和状态查询的结构。保持现有工具名及字段。为旧协议保留对象根，`structuredContent` 与 JSON 文本承载相同信息。搜索缺失凭据提供对应的恢复入口。
- `src/server.ts` 选择一个部署方式并注册工具。现有 `createSearchServer` 调用继续可用，多用户入口走显式构造函数，且服务返回中的 `log_file` 固定为空。设备授权的状态推进和关闭集中在 `src/device-login.ts`，复用已有 OAuth 实现。

GitHub MCP 的部署配置也把可用工具作为运营者控制的范围 [5]。Anthropic 的工具工程实践建议围绕常用工作流保留少量明确职责的工具，并用典型任务迭代描述和返回值 [6]。本服务的代表性任务是带筛选的搜索、无凭据时的授权恢复，以及多用户分别使用自己的计费账户。两种 HTTP 入口按部署职责暴露搜索。

## 上游响应与证据

Responses API 可同时返回回答、推理和工具调用。同步工具调用与内联引用分别出现在输出项及回答注释中 [7], [8], [9]。

1. 优先使用非空的顶层 `output_text`。否则从所有可见助手消息提取文本，按顺序用空行拼接。继续接受已有的嵌套消息和纯文本兼容形状。
2. 分别采集顶层引用和可见回答里的注释。去掉空值、非法地址和包含用户信息的 URL，按首次出现顺序对来源 URL 去重。内联引用保留供应商给出的合法索引。索引属于供应商原始文本，拼接或去空白后不重新定位。
3. `search_execution: "observed"` 表示上游响应中出现 X Search 工具名、已知内部工具名、`xs_` 调用标识或正数的 X 帖子/账号获取计数 [10]。通用工具调用继续作为诊断数据返回。回答缺少引用时仍返回 `degraded`，agent 可以据此降低对事实断言的信任。
4. 将解析放在 `src/search-response.ts`，把凭据选择、请求、OAuth 401 后单次强刷和日志持久化留在 `src/search.ts`。上游失败在公共返回中使用固定消息，本地已有的受控诊断日志保留排查上下文。

## 本地存储

认证文件和调用日志使用 `0600`，由服务创建的目录使用 `0700`。配置指向既有目录时保留目录权限。对日志的顶层查询、请求体、响应体和错误字段使用同样的已知凭据格式脱敏。日志回归直接检查磁盘上的序列化结果，覆盖请求体以外的副本。

## 验收与边界

官方 TypeScript SDK 用于检查实际协议消息。Inspector 提供可脚本化的连接检查，Conformance 为 SDK 和服务提供可按场景执行的协议测试 [11], [12], [13]。项目把可重复的服务回归分两层运行。

| 验证入口 | 覆盖内容 |
| --- | --- |
| `npm test` | 工具清单、参数边界、返回结构、真实上游形状的夹具、Grok 设备登录状态、HTTP 传输与多用户凭据隔离 |
| `npm run verify:package` | 真实 tarball 安装与 npm bin 启动，协议协商，结构化工具发现，无凭据的 stdio 恢复提示 |
| 独立 Codex 连接 | 从本轮 tarball 安装后的入口发现工具，使用独立空凭据路径 |

当前多用户限额在单进程内记账。只有部署到多副本且需要全局公平限额时，共享限额存储才带来收益。URL elicitation 可作为后续远程设置页体验的独立方案，实施前需要明确客户端能力与用户身份绑定 [14]。本轮把现有认证和搜索路径做成可测试的协议契约，交付条件是本地测试、安装包和客户端验收。

## References

[1] Model Context Protocol. “Overview.” Model Context Protocol Specification, 2026-07-28. Accessed: Nov. 30, 2026. [Online]. Available: https://modelcontextprotocol.io/specification/2026-07-28/basic/transports

[2] Model Context Protocol. “Authorization.” Model Context Protocol Specification, 2026-07-28. Accessed: Nov. 30, 2026. [Online]. Available: https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization

[3] Model Context Protocol. “Tools.” Model Context Protocol Specification, 2026-07-28. Accessed: Nov. 30, 2026. [Online]. Available: https://modelcontextprotocol.io/specification/2026-07-28/server/tools

[4] Model Context Protocol. “Tools.” Model Context Protocol Specification, 2025-11-25. Accessed: Nov. 30, 2026. [Online]. Available: https://modelcontextprotocol.io/specification/2025-11-25/server/tools

[5] GitHub. “Server configuration guide.” GitHub MCP Server. Accessed: Nov. 30, 2026. [Online]. Available: https://github.com/github/github-mcp-server/blob/main/docs/server-configuration.md

[6] Ken A, “Writing effective tools for agents — with agents,” *Anthropic Engineering*, Sep. 11, 2025. [Online]. Available: https://www.anthropic.com/research/writing-tools-for-agents

[7] “Troubleshooting reasoning.” SpaceXSI Docs. Accessed: Nov. 30, 2026. [Online]. Available: https://docs.x.ai/developers/advanced-api-usage/troubleshooting-reasoning

[8] “Streaming & synchronous requests.” SpaceXSI Docs. Accessed: Nov. 30, 2026. [Online]. Available: https://docs.x.ai/developers/tools/streaming-and-sync

[9] “Citations.” SpaceXSI Docs. Accessed: Nov. 30, 2026. [Online]. Available: https://docs.x.ai/developers/tools/citations

[10] “Tool usage details.” SpaceXSI Docs. Accessed: Nov. 30, 2026. [Online]. Available: https://docs.x.ai/developers/tools/tool-usage-details

[11] Model Context Protocol. “Model Context Protocol TypeScript SDK.” GitHub. Accessed: Nov. 30, 2026. [Online]. Available: https://github.com/modelcontextprotocol/typescript-sdk

[12] Model Context Protocol. “MCP Inspector.” GitHub. Accessed: Nov. 30, 2026. [Online]. Available: https://github.com/modelcontextprotocol/inspector

[13] Model Context Protocol. “Conformance tests for MCP.” GitHub. Accessed: Nov. 30, 2026. [Online]. Available: https://github.com/modelcontextprotocol/conformance

[14] Model Context Protocol. “Elicitation.” Model Context Protocol Specification, 2026-07-28. Accessed: Nov. 30, 2026. [Online]. Available: https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation
