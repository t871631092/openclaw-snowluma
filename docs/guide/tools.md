# Agent 工具

插件通过 `channels.snowluma.tools.enabled`（默认 `true`）注册四个 Agent 工具，定义在 `src/tools.ts`。它们有一个共同的设计原则：**永远不会抛出异常**——账号未配置、SnowLuma 调用失败、参数不合法，任何失败都会折叠成一个 `details.status === "failed"` 的正常返回值，而不是让 Agent 的工具调用中断报错。

前三个工具都接受可选的 `accountId` 参数来指定操作哪个 SnowLuma 账号，省略时使用 `"default"` 账号（见[配置参考 · 多账号](/guide/configuration#多账号)）。工具执行时会优先复用网关已经建立的长连接（如果该账号的网关正在运行），否则临时开一个连接、用完即关（见 `src/client.ts` 的 `acquireActionClient`）。

其中 `snowluma_get_history` 和 `snowluma_get_group_members` 是**只读查询**；`snowluma_view_image` 会下载图片字节，因此额外受 `channels.snowluma.image` 一组配置约束，也可以用 `image.tool: false` 单独关掉而保留其他工具。`snowluma_clean_media` 会删除本地文件，但只按配置里的固定规则删。

## `snowluma_get_history`

获取指定 QQ 群聊或私聊的历史消息，按时间从旧到新排序渲染。

### 参数

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `target` | `string` | 是 | 会话目标：`group:<群号>` / `private:<QQ号>`，裸数字视为私聊（复用 `parseTarget`，格式规则见[动作与消息目标](/guide/actions-and-targets)）。 |
| `count` | `number` | 否 | 返回的消息条数。**默认 `20`，夹取到 `[1, 100]` 区间**——传入超出该区间的数字会被夹到边界值，而不是报错；传入非数字/非有限数会直接回退为默认值 `20`。 |
| `messageSeq` | `number` | 否 | 分页锚点，对应 SnowLuma 的 `message_id`，从该消息向更早翻页。 |
| `accountId` | `string` | 否 | SnowLuma 账号 id，默认 `"default"`。 |

`target` 解析失败（既不是 `group:<数字>`/`private:<数字>`，也不是裸数字）会直接返回失败结果，不会发起任何 SnowLuma 调用。

### 底层调用

- `target.kind === "group"` ⇒ `client.getGroupMessageHistory({ group_id, count, message_id: messageSeq })`
- `target.kind === "private"` ⇒ `client.getFriendMessageHistory({ user_id, count, message_id: messageSeq })`

拿到的消息数组会按 `time` 字段**重新排序为升序**（不依赖 SnowLuma 返回的原始顺序），再逐条渲染成一行。

### 输出格式

每条消息渲染为：

```text
[HH:mm:ss] 昵称(QQ号): 消息文本
```

昵称优先取 `sender.card`（群名片），其次 `sender.nickname`；文本部分复用 `renderSegments`——图片渲染为 `[图片]`，语音为 `[语音]`，合并转发为 `[合并转发]` 等占位符（与入站消息的渲染规则完全一致，见 `src/segments.ts` 的 `PLACEHOLDERS`）。没有任何历史消息时，文本是 `（无历史消息）`。

**带图片的那一行会多出一个 `[msgId:<消息 id>]` 标记**，例如 `[09:58:40] 李四(10002): [msgId:112] [图片]`。这是留给 `snowluma_view_image` 的把手——没有它，`[图片]` 占位符对 Agent 来说是个死胡同。不含图片的行格式不变；`message_id` 不是纯整数时也不会印出把手（那样的 id 对工具没用，而且是可以伪造出一整行的注入面）。

### 示例调用

```json
{ "target": "group:20000002", "count": 30 }
```

### 示例渲染输出

```text
[09:58:12] 张三(10001): 大家好
[09:58:40] 李四(10002): 早上好[图片]
[10:00:05] 王五(10003): 昨天开会的记录发一下 [合并转发]
```

对应的 `details` 字段（供 Agent/上游程序做结构化消费，不是渲染给用户看的文本）：

```json
{
  "status": "ok",
  "target": "snowluma:group:20000002",
  "count": 3,
  "messages": [ /* 排序后的原始消息对象数组 */ ]
}
```

失败时返回（例如账号未配置 `wsUrl`/`httpUrl`）：

```json
{ "status": "failed", "error": "SnowLuma 账号「default」未配置 wsUrl/httpUrl，无法执行该操作。" }
```

## `snowluma_get_group_members`

获取指定 QQ 群的成员列表。

### 参数

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `groupId` | `number \| string` | 是 | 群号；字符串会被 `Number()` 转换，转换失败（非数字字符串）直接返回失败结果。 |
| `noCache` | `boolean` | 否 | 跳过缓存，强制向 SnowLuma 请求最新数据；非布尔值一律视为未设置（透传 `undefined`）。 |
| `limit` | `number` | 否 | 返回的最大成员数。**默认 `100`，夹取到 `[1, 500]` 区间**，规则同 `count`。 |
| `accountId` | `string` | 否 | SnowLuma 账号 id，默认 `"default"`。 |

### 底层调用

`client.getGroupMemberList(groupId, { noCache })`。

### 输出格式

每个成员渲染为：

```text
昵称/群名片(QQ号) — role
```

名字优先取 `card`（群名片），其次 `nickname`，都没有则显示 `?`；`role` 直接原样输出 SnowLuma 返回的角色字符串（`owner` / `admin` / `member` 等），缺失时回退为 `member`。当群成员数量超过 `limit`，会在渲染文本末尾追加一行截断提示；`details.total`/`details.shown` 分别是群实际成员总数和本次实际返回的条数，供 Agent 判断是否需要提高 `limit` 或翻页。没有成员信息时，文本是 `（该群暂无成员信息）`。

### 示例调用

```json
{ "groupId": 20000002, "noCache": true, "limit": 50 }
```

### 示例渲染输出

```text
群主张三(10001) — owner
管理员李四(10002) — admin
王五(10003) — member
```

如果这个群实际有 120 名成员而 `limit` 是 50，输出末尾会追加：

```text
（仅显示前 50 / 共 120 名成员）
```

对应的 `details` 字段：

```json
{
  "status": "ok",
  "groupId": 20000002,
  "total": 120,
  "shown": 50,
  "members": [ /* 本次实际返回的成员对象数组 */ ]
}
```

## `snowluma_view_image`

读取某条 QQ 消息里的图片并交给模型识别。**当前这条消息自带的图片已经随对话一起送达，不需要调用本工具**——它是给引用块、历史记录、合并转发里那些只被「提到」的图片准备的。整条链路和 OpenClaw 侧需要的配合见[图片识别](/guide/images)。

`channels.snowluma.image.tool: false` 可以单独关掉这个工具。

### 参数

没有必填字段，但 `messageId` 与 `url` 至少要给一个。

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `messageId` | `number \| string` | 二选一 | 要查看图片的 QQ 消息 id。引用块与合并转发节点里写的 `messageId=...`、历史记录行里的 `[msgId:...]`、以及图片下载失败时补上的同类提示，都可以直接填；`message_id` 是等价写法。插件会用 `get_msg` 取回这条消息，图片地址由 SnowLuma 给出。 |
| `url` | `string` | 二选一 | 直接给出图片地址（`http`/`https` 或 `data:` URL）。**受 `image.allowedHosts` 限制**，默认只放行 QQ 官方图床域名。 |
| `index` | `number` | 否 | 该消息里的第几张图片，从 1 开始，默认 `1`，夹取到 `[1, 50]`。 |
| `mode` | `"image" \| "describe"` | 否 | 默认 `"image"`。 |
| `prompt` | `string` | 否 | 仅 `describe` 模式使用，例如「图里的报错信息是什么」。 |
| `accountId` | `string` | 否 | SnowLuma 账号 id，默认 `"default"`。 |

### 两种模式

- **`mode: "image"`（默认）**：返回一个文本块加一个 `{ type: "image", data, mimeType }` 图片块，图片本身进入当前模型的上下文。**要求当前模型在 OpenClaw 的模型目录里声明了 `"input": ["text", "image"]`**，否则模型收到的是一个它无法解读的内容块。
- **`mode: "describe"`**：把图片交给 OpenClaw 的图像理解模型（`tools.media.image`），只返回一段文字描述。主模型不支持视觉时用这个。

两种模式下图片都会先压缩、并写入 OpenClaw 的媒体目录，但**压缩的尺度不同**：

- `image` 模式套用 OpenClaw 自己给工具返回图片定的信封——长边 1200px（可用 `agents.defaults.imageMaxDimensionPx` 调整）、5 MiB，且 `image.maxDimensionPx` 只能把它调得更小、不能放宽。插件工具返回的内容块是直接进模型上下文的，宿主不会再消毒一次，所以这一道必须由工具自己把关。压不进去时工具会明确报错而不是硬塞。
- `describe` 模式只按 `image.maxDimensionPx` / `image.maxBytes` 压缩：这条路径的字节只会落成一个文件给图像理解模型去读，不进当前上下文，用上下文预算去卡它没有意义。

### 示例调用

```json
{ "messageId": 111 }
```

```json
{ "messageId": 111, "index": 2, "mode": "describe", "prompt": "图里的报错信息是什么" }
```

### 示例返回

`image` 模式的 `content` 是两个块：

```text
消息 111 第 1 张图片（image/png，48213 字节）：
<图片块>
```

对应的 `details`：

```json
{
  "status": "ok",
  "mode": "image",
  "source": "消息 111",
  "index": 1,
  "total": 2,
  "mime": "image/png",
  "bytes": 48213,
  "path": "/…/media/inbound/图片---<uuid>.png"
}
```

### 独有的失败场景

| 场景 | 触发条件 |
|---|---|
| 运行时未就绪 | 网关尚未启动、`PluginRuntime` 还没发布 |
| 消息里没有图片 | `get_msg` 取回的消息不含 image 段 |
| `index` 越界 | 该消息的图片数少于 `index` |
| 域名不被允许 | `url` 的主机不在 `image.allowedHosts` 里（**不会发起任何请求**） |
| 内容不是图片 | 下载/解码到的字节按魔数判定不是图片——**声明的类型不作数**，`data:image/png,<HTML>` 会被拒绝 |
| 宿主没有媒体能力 | OpenClaw 版本未提供 `channel.media.readRemoteMediaBuffer`（旧名 `fetchRemoteMedia`） |
| 图片压不进信封 | `mode: "image"` 且图片压到最低档仍超过 5 MiB——改用 `mode: "describe"` |
| 图像理解未配置 | `mode: "describe"` 但 `tools.media.image` 没有可用的视觉模型 |

## `snowluma_clean_media`

清理本插件保存到本地的过期图片和语音。规则写在 [`mediaCleanup`](/guide/configuration#mediacleanup-清理工具的规则) 里，调用时改不了，文件范围见[媒体文件与清理](/guide/media-files)。

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `dryRun` | `boolean` | 否 | `true` 时只统计会删除哪些，不实际删除。默认 `false`。 |

返回示例：

```text
已删除 12 个图片文件、0 个语音文件，共 8.4 MB。
未到期保留 5 个。规则：图片超过 7 天的删除，语音超过 1 天的删除。
```

## 失败模式一览

四个工具的失败结果结构完全一致：`{ content: [{ type: "text", text }], details: { status: "failed", error } }`，`text` 与 `details.error` 内容相同。常见失败原因：

| 场景 | 触发条件 |
|---|---|
| 账号未配置 | 指定的 `accountId` 对应账号既没有 `wsUrl` 也没有 `httpUrl` |
| 参数不合法 | `target` 无法解析成 `group:<数字>`/`private:<数字>`；`groupId` 无法转换成有限数字 |
| SnowLuma 调用失败 | 连接失败、鉴权失败、请求超时（`requestTimeoutMs`）等，错误信息来自底层异常的 `.message` |
