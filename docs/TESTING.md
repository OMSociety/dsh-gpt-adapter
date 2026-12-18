# 本地验证记录

Windows，DSH Desktop `0.3.0-rc.4`，Node `24.22.3`，pi-ai `1.9.0`，OpenAI SDK `7.59.0`。仅使用模拟线路和测试素材。

| 范围 | 结果 |
| --- | --- |
| 上游 `5241d75` | `node --test test/audio-input.test.mjs` 通过 23/25，另两项因 PATH 找不到 FFmpeg 失败。 |
| 当前仓库 | `npm test --offline` 通过 40/40。覆盖工具回执缺失、失败、重复、提供商与开关组合、非目标模型、历史重放、账号或端点变化、文件权限、模拟嵌套工具、缓存、取消、失败重试及卸载互斥。 |
| 本机音频 | 用 `imageio_ffmpeg` 实际编码和解码；检查三档精度、五种格式、长音频降档、20 分钟边界、取消及临时文件回收。 |
| 桌面协议 | `test/desktop-check.mjs` 通过。真实 LlmRuntime、pi-ai 和 SDK 处理测试 WAV 和 MP4。替换网络发送并检查 JSON、multipart、删除和模拟流结束；启用前和卸载后的普通请求一致。 |
| 自主读取 | 在没有用户文件名和附件的步骤中，用桌面版 LocalFileSystem 枚举测试目录，分别调用 `read_audio` 和 `read_video`。核对读取字节的摘要、下一步模拟请求里的 `input_audio` 和 `input_video_reference`，以及卸载时的模拟删除。 |
| 配置 | 模拟提供商卡片与配置快照，检查同名提供商隔离、单项授权、音频精度保留、旧快照冲突和只读状态。在桌面配置 schema 中核实未填模型的既有单项授权不扩大。 |
| 界面 | 仅显式 `openai-responses`、HTTPS 且模型列表中有唯一目标模型时，在展开的模型行显示复选框。离线 Chromium 使用桌面版 React、ModelRow 和 Checkbox，模拟配置、主题与槽位，检查模型折叠、协议切换、重新挂载、中英文、窄屏、点击和空格键切换。 |

## 复测

模型行没有独立插件槽位。升级 DSH 后，核对提供商卡片内的 `data-row-key`、`data-expanded` 和输入类型分组。展开目标模型应只出现一个「OpenAI 音视频」复选框，收起后提供商列表不应留有选项。

在仓库根目录使用 Node 24 与可用的 FFmpeg 运行 `npm test --offline`。桌面协议检查需在有 `DSH_INSTALL_DIR`、`DSH_NODE_EXECUTABLE` 的 DSH PowerShell 环境中，以独立进程运行：

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
& $env:DSH_NODE_EXECUTABLE test/desktop-check.mjs
```

## 未验证

未在运行中的桌面设置页提交更改或执行真实 PTC 会话。未调用用户线路，无法确认其模型、媒体支持、收费、实际识别效果或远端删除。样例 MP4 无音轨，不能验证音画联合理解。真实验收需另行授权目标提供商、上传内容及费用，使用答案未写入提示的随机合成有声片段，并检查提供商侧清理结果。
