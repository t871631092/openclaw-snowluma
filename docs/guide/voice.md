# 语音转文字

QQ 语音会先转成文字，再交给 Agent。Agent 看到的是：

```
[语音转文字：明天下午三点开会]
```

转写失败时显示 `[语音，转文字失败]`，这样 Agent 会知道没听清，而不是去猜。

## 哪些语音会转

- 私聊里直接发的语音；
- 被引用的语音，例如引用一条语音再问「他说了什么」；
- 回复时带入的[历史消息](/guide/configuration#receive-history-回复时带入的历史聊天上下文)里的语音。QQ 语音不能带 @，所以群里通常是先发语音、再 @ 机器人，走的就是这一条。

一轮最多转 4 条，依次优先被引用的、当前的、最近的历史消息，其余保留 `[语音]`。定时摘要、`/summary` 和合并转发里的语音不转。

语音内容不会被当成命令执行，说「/reset」不会重置会话。

## 怎么转

1. **QQ 自带的语音转文字**：调用 SnowLuma 的 `fetch_ptt_text`。不需要模型，也不用下载音频。
2. **OpenClaw 的语音转写**：第一步失败时，用 `get_record` 让 SnowLuma 转成 mp3，交给 OpenClaw 转写，完成后立刻删除文件。

第一步不需要任何配置。第二步需要 OpenClaw 有可用的语音识别模型，用这条命令查看：

```bash
openclaw infer audio providers
```

没有的话，在 `tools.media.models` 里加一个带 `capabilities: ["audio"]` 的模型。只用第一步也可以，不配就行。

::: warning 可能产生费用
如果 OpenClaw 已经配置了支持语音识别的模型服务商，第二步会自动使用它，并按该服务商的规则计费。不想用的话设置 `tools.media.audio.enabled: false`。
:::

## 配置

```json5
{
  channels: {
    snowluma: {
      voice: {
        enabled: true, // 默认开启
        timeoutMs: 30000, // 一轮里全部语音的总预算
      },
    },
  },
}
```

## 排查

日志里搜 `fetch_ptt_text` 或 `voice transcription`。

| 日志 | 含义 |
|---|---|
| `fetch_ptt_text(...) failed: ...` | QQ 没有给出文字，或 SnowLuma 版本太旧不支持。会继续尝试第二步 |
| `get_record returned no audio` | SnowLuma 版本太旧，不支持 `out_format`，请升级 |
| `no transcript (is tools.media.audio configured?)` | OpenClaw 没有可用的语音识别模型，或语音里没有人声 |
