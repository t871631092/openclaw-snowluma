# 百炼工具

阿里云百炼的 Token Plan 个人版 Standard / Pro 套餐每月附赠一批工具的免费额度（[官方说明](https://docs.bailian.console.aliyun.com/zh/model-studio/token-plan-harness-benefits)）。插件把有免费额度的工具都接了进来：OpenClaw 已有同类工具的，注册成它的 provider；没有的，注册成独立工具。它们对所有通道的 Agent 生效，不只是 QQ。

| 百炼工具 | 每月额度（Standard / Pro） | 接入方式 |
|---|---|---|
| 联网搜索增强版 | 100 / 500 次 | `web_search` 的 `bailian` provider，见[联网搜索](/guide/web-search) |
| 网页解析 | 1,000 / 5,000 次 | `web_fetch` 的 `bailian` provider |
| 图像生成 | 20 / 50 张 | `image_generate` 的 `bailian` provider |
| 语音合成 | 1 万 / 1 万字符 | `tts` 的 `bailian` provider |
| 垂类搜索 | 100 / 500 次 | 工具 `bailian_poi_search`、`bailian_medical_search` |
| 代码解释器 | 100 / 500 次 | 工具 `bailian_run_python` |
| 语音识别 | 5 / 5 小时 | 工具 `bailian_speech_to_text` |

额度以百炼控制台为准。

::: warning 额度用完会继续计费
免费额度用尽后，百炼按目录价 88 折后付费，不会自动停用；没有这两档套餐的账号从一开始就按量计费。要避免扣费，请配置下面的[额度检查](#额度检查)。
:::

## 先确认已开通

在 [MCP 广场](https://agent.console.aliyun.com/store/mcp)查看每个工具：带 **One Key** 标识的不用手动开通，首次调用自动生效；没有标识的要先点「立即开通」，否则调用会失败。

## 额度检查

百炼的 `sk-` 密钥查不到额度，需要另外给网关设置一对阿里云 AccessKey 环境变量：

```bash
ALIBABA_CLOUD_ACCESS_KEY_ID=...
ALIBABA_CLOUD_ACCESS_KEY_SECRET=...
```

也可以在控制台的配置页「环境变量」分区里，把这两项加到 `env.vars`（即 `openclaw.json` 的 `env.vars`），保存后重启网关。Secret 在界面里会被遮盖，但在 `openclaw.json` 里是明文。网关进程已有同名变量时，以进程里的为准。

设置后会启用两项功能，不设置则都不启用，工具照常调用：

1. **调用前检查额度**：上面 7 个工具每次调用前都会确认剩余额度，不够、已到期或**查不到**时都不调用，并把原因告诉 Agent。
2. **显示 Token Plan 用量**：在 `openclaw status --usage` 和控制台的 Usage 页显示为「百炼 Token Plan」。聊天里的 `/status` 只显示当前模型所属 provider 的用量，`qwen-token-plan` 归官方 qwen 插件所有，所以不会出现在那里。

请使用专用的 RAM 用户，不要用主账号的 AccessKey。它需要：

- 系统策略 `AliyunTokenPlanReadOnlyAccess` 和 `AliyunBSSReadOnlyAccess`；
- 自定义策略，允许 `modelstudio:GenerateCLIAccessToken`（资源 `*`）；
- 百炼控制台「成员与权限」里，默认业务空间的 `智能体-操作` 权限。

AccessKey 必须和 `sk-` 密钥属于同一个阿里云账号，否则查到的是别人的额度。

::: tip 检查的精度
- 读数缓存 1 分钟，期间的调用在本地扣减。其他程序同时使用同一账号时，仍可能略微超出。
- 语音合成按每个汉字 2 个字符估算，宁可提前停止。语音识别事先不知道音频时长，只确认还有剩余，最后一次可能超出。
- 查询走的是百炼控制台的内部接口（和官方 `bl` 命令行相同），没有公开文档。接口变动时工具会停止调用；清空这两个变量即可恢复不检查的状态。
:::

## 配置

所有工具共用一个密钥，也就是联网搜索的那个：

```json5
{
  plugins: {
    entries: {
      "openclaw-snowluma": {
        enabled: true,
        config: {
          webSearch: { apiKey: "sk-..." }, // 或者用环境变量 DASHSCOPE_API_KEY
        },
      },
    },
  },
  // 以下都可选：明确指定用百炼
  tools: {
    web: {
      search: { provider: "bailian" },
      fetch: { provider: "bailian" },
    },
  },
  agents: {
    defaults: {
      mediaModels: { image: { primary: "bailian/image-gen" } },
    },
  },
  tts: {
    provider: "bailian",
    providers: { bailian: { speakerVoice: "温柔女声" } },
  },
}
```

改完后重启网关。必须用普通的百炼 Key（`sk-...`），Token Plan 的模型专用 Key（`sk-sp-...`）不能调用这些服务。

配好密钥后，四个 `bailian_*` 工具就会出现；没有指定 provider 时，OpenClaw 也可能自动选中百炼来抓网页、生图或合成语音。群里的人都能让 Agent 调用这些工具，不想开放的可以用 OpenClaw 的工具策略禁掉：

```json5
{ tools: { deny: ["bailian_run_python", "image_generate"] } }
```

::: tip SecretRef
如果 `apiKey` 写成 SecretRef，OpenClaw 只保证在百炼被选为搜索或抓取 provider 时解析它。其他工具报 `Missing or unresolved Bailian API key` 时，请改用环境变量 `DASHSCOPE_API_KEY`。
:::

## 说明与限制

- **网页解析**：`web_fetch` 总是先自己抓取，抓取或正文提取失败时才交给百炼，所以额度消耗比抓取次数少。
- **图像生成**：只支持文生图。百炼的图片编辑要求原图有公网地址，而 OpenClaw 给的是图片内容，因此没有接入。支持 1:1、3:4、4:3、9:16、16:9。模型由百炼决定，`image-gen` 只是占位名。
- **语音合成**：可选音色有电商直播男、电商直播女、温柔女声、沉稳男声、英文男声、英文女生、老年女声、老年男声、童声男、童声女。
- **代码解释器**：代码在百炼的云端沙箱里运行，接触不到网关所在的机器。只返回文字结果，不返回图表。
- **语音识别**：只接受公网可访问的音视频地址。百炼不收本地文件，所以它没有接入 OpenClaw 的自动语音转写。QQ 语音消息走的是另一条路，见[语音转文字](/guide/voice)。

## 排查

| 错误 | 含义 |
|---|---|
| `Missing or unresolved Bailian API key` | 没有配置密钥，或 SecretRef 没有被解析 |
| `HTTP 401/403` | 密钥无效、类型不对，或账号没有该服务的权限 |
| `This OpenClaw runtime has no channel.media download helper` | OpenClaw 版本太旧，无法下载生成的图片或音频 |
