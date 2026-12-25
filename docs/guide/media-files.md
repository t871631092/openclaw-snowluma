# 媒体文件与清理

QQ 图片要先下载到本地，模型才能看到（原因见[图片识别](/guide/images)）。每张图会在磁盘上存两份，OpenClaw 默认都不清理，长期使用会越积越多。

## 文件在哪里

默认的状态目录是 `~/.openclaw`。

| 位置 | 内容 | 用什么清理 |
|---|---|---|
| `media/inbound/` | 插件下载的图片，以及转写时的临时语音 | `snowluma_clean_media` |
| Agent 工作目录的 `media/inbound/openclaw-staged-*/` | OpenClaw 为每轮对话复制的一份（2026.8.1，以及使用沙箱时） | `snowluma_clean_media` |
| `media/turn-input-*/` | 同上（2026.12.20） | `snowluma_clean_media` |
| `media/` 下的其他内容 | 其他通道的附件、生成的图片等 | OpenClaw 的 `attachments.ttlHours`，默认不清理 |

## 清理工具

让 Agent「清理一下 QQ 图片」，它会调用 `snowluma_clean_media`。插件不会自己定时清理。想先看看会删多少，可以说「先预览，不要删」。

规则是固定的：

1. **只删本插件保存的文件**，靠文件名识别，OpenClaw 复制时会保留这个名字。其他通道和你自己的文件不受影响。
2. **按类别和时间删**：

   | 类别 | 文件名 | 默认规则 |
   |---|---|---|
   | 图片 | `snowluma-image-*` | 删除超过 7 天的 |
   | 语音 | `snowluma-voice-*` | 转写完立刻删除；残留的由工具删除超过 24 小时的 |

3. **规则只能在配置里改**。工具不接受时间、路径等参数，所以群成员最多只能触发一次清理，不能让它多删。

```json5
{
  channels: {
    snowluma: {
      mediaCleanup: {
        imageHours: 168, // 0 表示一直保留
        voiceHours: 24,
      },
    },
  },
}
```

不想让群成员触发的话，用 OpenClaw 的工具策略禁用：`{ tools: { deny: ["snowluma_clean_media"] } }`。

图片删除后，Agent 不能再从本地打开它。需要长期保存的图片，请让 Agent 另存到别的位置。

## 清理旧文件

升级前下载的图片没有这个名字，清理工具认不出来，不会删除。

`~/.openclaw/media` 下的可以交给 OpenClaw 清理。注意它对所有通道生效，也包括生成的图片：

```json5
{ attachments: { ttlHours: 168 } } // 最长 168
```

工作目录里的副本 OpenClaw 不会清理，需要手动删一次。先在网关机器上看看有哪些、占多少空间（工作目录不在默认位置时请换成实际路径）：

```bash
du -sh ~/.openclaw/media/* ~/.openclaw/workspace*/media/inbound
find ~/.openclaw/workspace*/media/inbound -type f -mtime +7
```

确认都不需要后再删除：

```bash
find ~/.openclaw/workspace*/media/inbound -type f -mtime +7 -delete
```
