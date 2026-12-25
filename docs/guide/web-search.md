# 联网搜索（百炼）

插件向 OpenClaw 注册了一个 id 为 `bailian` 的 `web_search` provider，后端是阿里云百炼的「联网搜索增强版」MCP 服务。它接入的是 OpenClaw 自带的 `web_search` 工具，因此对所有通道的 Agent 生效，不只是 QQ。同一个密钥还会启用[其他百炼工具](/guide/bailian-tools)。

## 配置

```json5
{
  plugins: {
    entries: {
      "openclaw-snowluma": {
        enabled: true,
        config: {
          webSearch: { apiKey: "sk-..." }, // 也可以省略，改用环境变量 DASHSCOPE_API_KEY
        },
      },
    },
  },
  tools: {
    web: {
      search: {
        provider: "bailian",
        maxResults: 5, // 可选，1-10
        timeoutSeconds: 30, // 可选
        cacheTtlMinutes: 15, // 可选，0 表示不缓存
      },
    },
  },
}
```

改完后重启网关。注意密钥写在 `plugins.entries` 下，不是 `channels.snowluma` 下。

::: warning 使用普通的百炼 API Key
要用 `sk-...` 格式的百炼 API Key。Token Plan 的模型专用 Key（`sk-sp-...`）不能调用这个服务。该服务按次计量，套餐额度与计费以[百炼文档](https://help.aliyun.com/zh/model-studio/token-plan-harness-benefits)为准。
:::

::: tip 没有指定 provider 时
如果没有设置 `tools.web.search.provider`，OpenClaw 会自动选择第一个配置了密钥的 provider。本 provider 排在 Brave、Gemini、Tavily 等之后，但只要设置了 `DASHSCOPE_API_KEY`（哪怕原本只给模型用），它就可能被选中并产生调用费用。不想要的话，请显式指定其他 provider，或设置 `tools.web.search.enabled: false`。
:::

## 工作方式

每次搜索建立一个短 MCP 会话：`initialize` → `tools/list` → `tools/call`。工具名和参数名不写死，而是按服务端声明的 `inputSchema` 匹配；返回内容里能识别出带网址的条目就整理成结果列表，否则原样作为文本交给 Agent。

成功的结果会缓存，失败不缓存。网页内容一律标记为不可信外部内容。

## 排查

| 错误 | 含义 |
|---|---|
| `missing_bailian_api_key` | 没有配置密钥，或 SecretRef 没有被解析 |
| `bailian_search_failed` + `HTTP 401/403` | 密钥无效、类型不对，或账号没有该服务的权限 |
| `bailian_search_tool_not_found` | 服务端没有带查询参数的工具；错误信息会列出它实际提供的工具名 |
| `bailian_search_timeout` | 超过 `timeoutSeconds` |
