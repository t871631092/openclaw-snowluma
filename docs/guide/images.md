# 图片识别

QQ 里的图片要真正被模型「看见」，需要插件和 OpenClaw 两侧同时到位。这一页说明插件做了什么、OpenClaw 需要怎么配合，以及两侧都对不上时会出现什么现象。

## 为什么必须先下载

QQ 的图片消息是 `[CQ:image,url=...]`，插件拿到的是一个 CDN 地址。直觉上把这个地址塞给模型就行了，但 OpenClaw 不是这么工作的：

- OpenClaw 把入站附件交给模型的方式，是在提示词里写一行 `[media attached: <本地路径> (image/jpeg) | <原始 URL>]`，再由嵌入式 Agent 的 `detectImageReferences` 把这行里的**路径**解析回来、读成图片块；
- 这个解析函数**显式拒绝 `http://` / `https://` 开头的引用**；
- 而那行 `[media attached: …]` 由宿主从上下文的 `media`（有序的附件事实列表）生成，只有 URL 没有本地路径的那一条不会变成图片。

所以只传 URL 的结果是：模型什么都看不到，连「这里有张图」都不会被告知。插件必须自己把字节抓下来、落到 OpenClaw 的媒体目录，再把**本地路径**交回去——这也正是内置的 Slack / Telegram / Mattermost 通道的做法。

## 插件这一侧做了什么

`src/image.ts` 负责整条链路，`src/dispatch.ts` 在把一轮对话交给 Agent 之前调用它：

1. 从这一轮批次里取出所有图片 URL（`segments.ts` 的 `extractImageUrls` 已经解析好）；
2. 按 `image.maxPerMessage` 去重、截断；
3. 调用宿主的 `runtime.channel.media.readRemoteMediaBuffer`（旧版叫 `fetchRemoteMedia`，openclaw 2026.8.1 起改名，插件两个都认）下载（最多 3 张并发，与内置 Slack 通道一致）——**走的是 OpenClaw 自己的 SSRF 防护、重定向上限和体积上限**，而不是裸 `fetch()`；超时会真正 `abort()` 掉请求，而不只是不再等待；
   - 下载回来的字节按**魔数**判定类型，不采信 `Content-Type`。这一条对 `data:` 引用同样成立：宿主的 `detectMime` 在自己嗅不出结果时会把传给它的 `headerMime` 原样返回，所以插件根本不把声明的类型交给它——否则「相信声明」和「嗅探」就是一回事了；
4. 超过 `image.maxDimensionPx` 的图片用宿主的 `resizeToJpeg` 压缩；
5. 调用 `runtime.channel.media.saveMediaBuffer` 写入 OpenClaw 的媒体目录（该目录本身就在宿主默认的「媒体可读根目录」里，无需额外配置）；
6. 把结果写成上下文里的 `media` —— 一个**有序**的附件事实列表（`{ path, url, contentType, kind }`），数组下标本身就是这张图的身份。同一份列表还会以 `MediaPath` / `MediaPaths` / `MediaType` / `MediaTypes` / `MediaUrl` / `MediaUrls` 这套旧字段再写一遍，顺序完全一致，只为兼容旧版宿主——openclaw 的这套兼容字段自 **2026-10-01** 起可被移除。

任何一步失败都只损失图片，不影响这轮回复：下载失败的那张会被跳过（三张成功两张就附带两张），全部失败则退回只带 URL 的旧行为，正文里的 `[图片]` 占位符仍在。

::: warning 这一步会阻塞回复
下载发生在 agent 收到这轮对话**之前**——期间用户看不到任何回应。所以除了单张的 `image.timeoutMs`，还有一个整阶段的硬预算 `image.totalTimeoutMs`（默认 30s）：超预算后不再开始新的下载，正在进行的那张也会被裁到剩余预算。没有它，等待时间会随图片数量线性增长（并发 3 时，10 张打不开的图就是 4 轮）。
:::

::: tip 内网地址
有些 OneBot 实现不返回 QQ CDN 地址，而是用自己的 HTTP 文件服务（例如 `http://192.168.1.5:3001/...`）。OpenClaw 的 SSRF 防护默认拦截内网目标，所以插件会**自动把该账号自己的 SnowLuma 主机加进豁免名单**——`wsUrl` / `httpUrl` 里的那个主机名。如果图片来自另一个内网地址，才需要打开内网开关：账号级的 `dangerouslyAllowPrivateNetwork`（与其他 OpenClaw 通道通用）或 `image.allowPrivateNetwork` 都可以。
:::

::: warning 只在实时消息里附带
`digest` 和 `/summary` 是对一段聊天记录的总结，可能横跨几十上百条消息。这两种批次不附带任何图片，转录文本里保留 `[图片]` 占位符。需要看其中某张图时，用下面的 `snowluma_view_image`。
:::

## OpenClaw 这一侧要怎么配合

### 1. 模型必须在模型目录里声明支持图片输入

这是最容易踩的一条，也是**只升级 SnowLuma 插件不会生效**的原因。

嵌入式 Agent 在加载提示词里的图片前会先检查 `model.input?.includes("image")`；OpenClaw 的媒体理解流程同样用 `modelSupportsVision(entry)` 判断「主模型是否原生支持视觉」。这两处读的都是**模型目录**（catalog），不是模型自己的实际能力。

模型目录的合并顺序是：pi 的注册表（`models.json`）→ 插件提供的补充条目 → 配置文件里的 `models.providers.*.models`，而且**后面的只在 `(provider, id)` 不存在时才追加**。也就是说，如果 `models.json` 里已经有一条 `zai/glm-5.3-flash` 且写着 `"input": ["text"]`，你在配置里再写一遍**不会覆盖它**。

::: warning `models.json` 的位置随版本变过
它在 **agent 目录**下，而 agent 目录是 per-agent 的：默认 `~/.openclaw/agents/<agentId>/agent/models.json`（`agentId` 通常是 `main` 或你在引导流程里起的名字），被 `agents.<id>.agentDir` 覆盖时以配置为准。老版本的扁平路径 `~/.openclaw/agents/models.json` 在 openclaw 2026.8.1 上**已经不对**。不确定就直接找：`find ~/.openclaw/agents -name models.json`。
:::

::: danger 模型目录随 openclaw 版本变化，务必自己确认
自带目录里有哪些 GLM 条目、各自声明了什么 `input`，**每个 openclaw 版本都不一样**：2026.5.7 的 z.ai 目录里没有 `glm-5.3-flash`，已有 GLM 条目中只有 `glm-5v-turbo` / `glm-4.6v` 声明了 `"input": ["text", "image"]`；2026.8.1 起 openclaw 改为向 provider **在线发现模型**（live model discovery），内置目录只留 `glm-5.x` 少数快照条目。

结论不变：**别假设目录里的条目声明了图片输入**。用 `openclaw models list` 确认你实际要用的那条，声明不对就按下面两种改法之一补上——否则图片会被静默丢弃，或者被转交给媒体理解流程。
:::

两种改法，任选其一：

**A. 直接改 agent 目录下的 `models.json`**（默认 `~/.openclaw/agents/<agentId>/agent/models.json`；条目已存在时的唯一办法）

```json
{
  "providers": {
    "zai": {
      "models": [
        {
          "id": "glm-5.3-flash",
          "name": "GLM-5.3 Flash",
          "input": ["text", "image"],
          "contextWindow": 128000,
          "maxTokens": 8192,
          "reasoning": false
        }
      ]
    }
  }
}
```

**B. 在 OpenClaw 配置里用一个自定义 provider id**（不与内置条目撞车，因此一定生效）

```json
{
  "models": {
    "providers": {
      "glm-vision": {
        "baseUrl": "https://api.z.ai/api/paas/v4",
        "api": "openai-completions",
        "apiKey": "...",
        "models": [
          {
            "id": "glm-5.3-flash",
            "name": "GLM-5.3 Flash",
            "input": ["text", "image"],
            "reasoning": false,
            "contextWindow": 128000,
            "maxTokens": 8192,
            "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 }
          }
        ]
      }
    }
  }
}
```

改完之后把 Agent 的默认模型指到这个条目上，并重启网关（模型目录是进程内缓存的）。

### 2.（可选）给非视觉模型配一个图像理解模型

如果主模型**不**支持图片，OpenClaw 会走 `tools.media.image` 指定的图像理解模型，把图片转成一段文字描述注入上下文。这条链路和上面是互斥的：主模型原生支持视觉时，OpenClaw 会跳过图像理解（日志里是 `Skipping image understanding: primary model supports vision natively`）。

`snowluma_view_image` 的 `mode: "describe"` 走的也是这条链路，所以配好它之后，即使主模型看不见图，Agent 也能主动问「这张图里写了什么」。

### 3. 不需要做的事

- **不需要**给插件配文件读取权限：图片写进的是 OpenClaw 自己的媒体目录，本来就在默认可读根目录里；
- **入站附件不需要**改 `agents.defaults.imageMaxDimensionPx`：插件在落盘前已经按 `image.maxDimensionPx` 压过一次，宿主装进提示词时还会再消毒一遍。但这个键**确实**决定 `snowluma_view_image` 在 `image` 模式下返回图片的上限（默认 1200px）——插件工具返回的内容块宿主不会再处理，所以那一道由工具按这个键把关，详见 [Agent 工具 · 两种模式](/guide/tools#两种模式)。

## 配置

全部位于 `channels.snowluma.image`（或 `channels.snowluma.accounts.<id>.image`）：

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `enabled` | `boolean` | `true` | 下载入站图片并作为附件交给模型 |
| `maxPerMessage` | `number` | `4` | 单轮最多附带几张图；多出来的保持 `[图片]` 占位符 |
| `maxBytes` | `number` | 见下 | 单张图片的下载上限（字节）；未设置时回落到 `mediaMaxMb` → `agents.defaults.mediaMaxMb` → 8 MiB |
| `maxDimensionPx` | `number` | `1600` | 超过该长边则压成 JPEG；`0` 表示不压缩 |
| `timeoutMs` | `number` | `20000` | 单张图片的下载超时 |
| `totalTimeoutMs` | `number` | `30000` | 整条消息全部图片的下载总预算（硬上限）；超时后未完成的图片保持 `[图片]` 占位符 |
| `allowPrivateNetwork` | `boolean` | 见下 | 允许从内网地址下载；SnowLuma 自身地址无需开启此项。未设置时取账号级的 `dangerouslyAllowPrivateNetwork` / `allowPrivateNetwork` / `network.*` |
| `tool` | `boolean` | `true` | 是否注册 `snowluma_view_image` 工具 |
| `allowedHosts` | `string[]` | QQ 图床域名 | **仅**限制 Agent 主动传给工具的 URL；入站事件里的图片不受此限制 |

`allowedHosts` 按域名后缀在标签边界上匹配：`qpic.cn` 匹配 `gchat.qpic.cn`，但不匹配 `evilqpic.cn`。填 `["*"]` 表示不限制。

::: warning 为什么工具的 URL 要单独限制
入站图片的地址是 QQ 连同消息一起给的，和消息本身同等可信。而工具参数是**模型写的**——一个不做校验的「下载这个 URL」工具就是一个可以被提示词注入操纵的 SSRF 原语。所以两条路径的信任级别不同：入站不过滤，工具过滤。
:::

## `snowluma_view_image`

当前这条消息里的图片已经随对话一起送达，**不需要**调用这个工具。它是给那些只在提示词里被「提到」的图片准备的：引用块里的、历史记录里的、合并转发里的。

为了让这些图片可达，插件会在这些地方留下 messageId：

- 引用块：`[引用 张三(10001) 于 09:58:12 的消息（含 1 张图片，可用 snowluma_view_image messageId=111 查看）：看这个]`
- 【历史聊天记录】块的行：`[13:17:23] Gordon(949798486):（含 1 张图片，可用 snowluma_view_image messageId=1066546327 查看） [图片]`
- 合并转发的节点行：`  - 王五(10003) 09:57:30（含 1 张图片，可用 snowluma_view_image messageId=777 查看）：[图片]`
- `snowluma_get_history` 的输出行：`[09:58:40] 李四(10002): [msgId:112] [图片]`
- 当前消息的图片**尝试下载但失败时**的补充说明：`（部分图片未能随消息送达，可用 snowluma_view_image messageId=901 查看）`

前四处只在对应消息确实带图、且拿得到一个可用的整数 id 时才出现。合并转发的节点常常不是真实消息、不带 id，这时不会给出无法使用的提示——`get_msg` 能否解析某个转发节点 id 取决于 OneBot 实现。

「带图」按**图片段**计数，不按我们解析出的地址数：哪怕某个 `[CQ:image]` 既没有 `url` 也没有 `file`（本地下不了），Agent 看到的仍然是一个 `[图片]`，而 `snowluma_view_image` 是拿 `messageId` 走 `get_msg` 重新取的，照样看得到。按地址数计的话，这类图会拿不到提示，而且印出来的张数会跟 Agent 眼前的占位符对不上，它传给工具的 `index` 也会错位。

提示统一贴在**署名和正文之间**（`[13:17:23] 甲(1):（含 …） [图片]`），不贴在正文后面：消息正文是原样透传的，一条以换行结尾的消息会把贴在后面的提示甩成独立的一行，看起来像是谁发的另一条消息；历史块超出 `receive.history.maxChars` 时的尾部截断也会留下这样一条没有署名的提示。

点名了 `snowluma_view_image` 的那三处（引用块、历史块、合并转发节点行）还都要求 `image.tool` 和 `tools.enabled` 同时开着——工具没注册时指过去只会让 Agent 白跑一趟。`snowluma_get_history` 的 `[msgId:…]` 不点名工具、只是个 id，不受这条约束。

这三处都**不看** `image.enabled`：引用、历史、合并转发里的图从来就不在下载范围内（只有触发这一轮的消息自带的图会被下载），所以既没有「尝试过」可言，也不跟任何设置冲突；`image.enabled` 为 `false` 时它们反而是看到那些图的唯一入口。

最后一处只在**真的失败**时出现，以下三种情况都不会提示：`image.tool` 为 `false`（工具压根没注册，指过去只会让 Agent 白跑一趟）、`image.enabled` 为 `false`（你本来就不想处理图片）、以及被 `maxPerMessage` 挡掉的那些（那是上限在起作用，不是失败——提示它等于把上限绕过去）。

参数与用法见 [Agent 工具 · snowluma_view_image](/guide/tools#snowluma-view-image)。

## 排查

| 现象 | 原因 |
|---|---|
| 模型说「我看不到图片」，日志里也没有下载记录 | `image.enabled` 为 `false`，或这是 digest/summary 批次 |
| 日志有 `image download failed`，错误里带 `SsrFBlocked` | 图片来自内网地址且不是 SnowLuma 本机——开 `image.allowPrivateNetwork` |
| 下载成功，模型仍看不到 | 模型目录里该模型的 `input` 不含 `"image"`，见上文第 1 条 |
| 提示词里出现的是一段文字描述而不是图片 | 主模型被判定为非视觉模型，走了 `tools.media.image` 的图像理解链路 |
| `channel.media.readRemoteMediaBuffer` 不存在 | 宿主 OpenClaw 版本过旧，未提供插件媒体运行时（旧名 `fetchRemoteMedia` 也没有）；插件会退回只带 URL 的行为 |
| 日志有 `image phase hit its …ms budget` | 一条消息里的图片太多或太慢，整阶段预算 `image.totalTimeoutMs` 用尽；已下完的照常附带 |
