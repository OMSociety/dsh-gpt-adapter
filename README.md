<div align="center">
  <img src="./icon.svg" width="80" height="80" alt="GPT 模型适配器 GPT Model Adapter">
  <h1>GPT 模型适配器 GPT Model Adapter</h1>
  <p>在 DSH 中，让当前会话的 GPT 直接听录音、听音乐、看视频。</p>

[![Version](https://img.shields.io/badge/Version-1.0.0-blue)](package.json) [![DSH](https://img.shields.io/badge/DSH-0.3.0--rc.4-4f6bed)](#快速开始) [![License](https://img.shields.io/badge/License-MIT-green)](LICENSE) [![Upstream Stars](https://img.shields.io/github/stars/CAOGGL/dsh-audio-input?label=Upstream%20Stars)](https://github.com/CAOGGL/dsh-audio-input) [![Upstream Issues](https://img.shields.io/github/issues/CAOGGL/dsh-audio-input?label=Upstream%20Issues)](https://github.com/CAOGGL/dsh-audio-input/issues)

[快速开始](#快速开始) • [配置项](#配置项) • [音视频输入](#音视频输入) • [对话工具](#对话工具) • [更新日志](#更新日志) • [许可证与致谢](#许可证与致谢)

</div>

> 本项目由 AI 辅助开发，供私人使用，尚未发布。中转商标注的模型名称不能证明实际后端或媒体能力。

## 快速开始

在 DSH Desktop 插件管理器中从本地安装 `dsh-gpt-adapter-1.0.0.tgz` 并启用。若已启用上游音视频插件，请先停用它。

1. 在「设置 → 模型」中保存使用 HTTPS 的 pi-ai 接入，协议选择 OpenAI Responses（`openai-responses`），模型列表中添加 `gpt-6.3-astra`。
2. 点击提供商的「编辑」，展开 `gpt-6.3-astra`，在「输入类型」中勾选「OpenAI 音视频」。默认关闭，勾选或取消勾选立即保存，编辑器的「取消」不会撤销这项更改。其他协议或未指定协议时不显示该选项。
3. 直接附加文件，或让助手自行查找并读取本机媒体。例如「听一下录音目录里最新的两段音频，比较背景噪声。」

> 开启后，助手可在 DSH 文件权限范围内自行选择本机媒体，向当前提供商发送转码后的音频或上传含音轨的 MP4 原片。切换线路、地址、账号或更改开关后，需重新读取或附加文件。

## 配置项

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| OpenAI 音视频 | 开关 | 关闭 | 同时开启当前提供商下 `gpt-6.3-astra` 的音频和视频输入，关闭时撤销该授权。 |
| 音频精度 `precision` | 枚举 | `balanced` | 省流 `compact`、标准 `balanced`、高精度 `high`，对已开启音频的线路生效。 |

默认配置如下。每条授权记录包含提供商 ID `provider`、模型 ID `model`、音频与视频权限 `audio`、`video` 和自动生成的授权版本 `revision`。单项授权保持原范围，关闭再开启后才会同时授权。开关不改变音频精度。地址和认证沿用 DSH，无需另填。

```json
{
  "routes": [],
  "precision": "balanced"
}
```

## 音视频输入

### 音频

支持 WAV、MP3、M4A、OGG 和 WebM 音轨，每个文件最多 100 MiB、20 分钟。本机 FFmpeg 将音轨转成 MP3，以 `input_audio` 交给当前 GPT，不经过语音转写。高精度超出单段预算时改用标准精度。追问时可再次发送上下文中的音频，每次请求按解码后 60 MiB 的预算优先保留最近的录音。

> **提示**：需要支持 `fd` 和 `libmp3lame` 的 FFmpeg。可用 `DSH_FFMPEG_PATH` 指定绝对路径，未指定时依次查找本机 Python 3.13 的 `imageio_ffmpeg` 和 PATH。纯视频无需 FFmpeg。

### 视频

支持最多 256 MiB 的 MP4。线路须支持 Files API（`purpose=user_data`）、`input_video_reference` 和服务端 `video_read`。观看步骤暂停使用客户端函数工具，下一步恢复。重看时可再次调用 `read_video` 或附加文件。

清除上下文不会删除原件、历史或远端副本。关闭视频或停用插件时，插件会尝试从原提供商删除缓存的副本。缓存仅保存在进程内；异常退出、上传后未收到文件 ID 或删除失败时，请到原提供商核对。

## 对话工具

| 工具 | 参数 | 用途 |
| --- | --- | --- |
| `read_audio` | `file_path` | 读取一个本机音频文件，下一步交给当前模型听取。 |
| `read_video` | `file_path` | 读取一个本机 MP4，下一步上传原片供当前模型观看。 |
| `clear_audio` | `names` 或 `all: true` | 停止发送指定的音频上下文。 |
| `clear_video` | `names` 或 `all: true` | 清除待发送的视频上下文。 |
| `manage_video_cache` | `action: "status"` 或 `"clear"` | 查看当前会话和授权下的远端缓存；删除时另传 `names` 或 `all: true`。 |

`file_path` 与 `read_image` 一样接受绝对路径或相对当前会话工作目录的路径。处理目录时，助手先列出文件，再逐个读取，无需用户逐个提供文件名。`names` 是含 1 至 64 个文件名的数组。

> 请听 @"D:\Music\demo.wav"，判断鼓点在哪一段开始变化。
>
> 请清除 demo.wav 的音频上下文。
>
> 请列出这条线路在当前会话中的视频缓存，并删除其中的 demo.mp4。

## 更新日志

[查看更新日志](CHANGELOG.md)

## 许可证与致谢

基于 CAOGGL 的 [DSH Audio Input](https://github.com/CAOGGL/dsh-audio-input/tree/5241d759646cf8bfc82c7d5fb5e5658b48e84ed6)，遵循 [MIT 许可证](LICENSE)。Stars 和 Issues 徽章指向上游项目。
