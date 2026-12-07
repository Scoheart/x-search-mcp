# Apps 与 Events

## 引用审阅

Apps 宿主在 `x_search` 返回后展示来源卡片。公开帖子进入视野时自动加载正文预览，点击卡片即可在 X 打开原帖。可按账号、帖子 ID 或网站筛选，通过卡片右上角的复选框选中来源，再点击 **Use selected sources** 加入对话。[MCP Apps](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx)

Apps 默认开启。设为 `X_SEARCH_APPS=off` 可关闭来源卡片和帖子预览，`x_search` 仍会返回答案和来源链接。stdio 客户端在 MCP 配置的 `env` 中设置，个人或多人 HTTP 服务在启动服务的环境中设置。修改后重启服务。

## 观察新证据

配置 xAI 凭据及 HTTP Bearer 后，在个人回环监听器上使用 Events。

```sh
x-search-mcp watch add "Grok release announcements" --every-minutes 15 --runs 8
x-search-mcp http --events
```

记录返回的观察 ID。每次开始检查即消耗一次预算，只有已观测到搜索执行时才记录新增帖子。规则最长运行七天，读取时最多回放最近七天的证据。中断的检查记为 `interrupted`，重启后会收敛超过时限的执行记录。用 `watch list` 查看规则，用 `watch remove <id>` 删除。私有状态默认记录在 `~/.config/x-search-mcp/events/watches.sqlite`，可通过 `X_SEARCH_EVENTS_DB` 指定文件。

客户端通过 `events/list` 发现 `x_search.evidence_found`，再向 `events/poll` 发送以下参数和对应的 `Mcp-Name` 头。

```json
{
  "name": "x_search.evidence_found",
  "arguments": { "watch_id": "replace-with-watch-id" },
  "cursor": null
}
```

第一次从当前进度开始。保存返回的游标，并在续读时传回。结果可用 `hasMore` 继续翻页，`truncated` 表示历史有缺口，`maxAgeMs` 可以限制重放范围。[MCP Events Beta](https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx)
