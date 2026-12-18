# 本地验证记录

Windows，DSH Desktop `0.3.0-rc.4`，Node `24.22.3`，pi-ai `1.9.0`，OpenAI SDK `7.59.0`。仅使用模拟线路和测试素材。

| 范围 | 结果 |
| --- | --- |
| 上游 `5241d75` | `node --test test/audio-input.test.mjs` 通过 23/25，另两项因 PATH 找不到 FFmpeg 失败。 |
| 当前仓库 | `npm test --offline` 通过 37/37。覆盖提供商与开关组合、非目标模型、历史重放、账号或端点变化、文件权限、模拟嵌套工具、缓存、取消、失败重试及卸载互斥。 |
| 本机音频 | 用 `imageio_ffmpeg` 实际编码和解码；检查三档精度、五种格式、长音频降档、20 分钟边界、取消及临时文件回收。 |
| 桌面协议 | `test/desktop-check.mjs` 通过。真实 LlmRuntime、pi-ai 和 SDK 处理测试 WAV 和 MP4。替换网络发送并检查 JSON、multipart、删除和模拟流结束；启用前和卸载后的普通请求一致。 |
| 配置 | 隔离 Cordis、配置编辑器和设置服务。模拟两条线路，分别开启音频和视频，保存高精度，验证旧版本写入冲突、重启恢复、重复加载及卸载还原。 |
| 界面 | 模拟配置和提供商服务，离线 Chromium 检查中英文、明暗配色、窄屏和重新挂载。 |

## 复测

在仓库根目录使用 Node 24 与可用的 FFmpeg 运行 `npm test --offline`。桌面协议检查需在有 `DSH_INSTALL_DIR`、`DSH_NODE_EXECUTABLE` 的 DSH PowerShell 环境中，以独立进程运行：

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
& $env:DSH_NODE_EXECUTABLE test/desktop-check.mjs
```

## 未验证

未安装到当前桌面配置，未跑完整桌面设置提交或真实 PTC 会话。未调用用户线路，无法确认其模型、媒体支持、收费、实际识别效果或远端删除。样例 MP4 无音轨，不能验证音画联合理解。真实验收需另行授权目标提供商、上传内容及费用，使用答案未写入提示的随机合成有声片段，并检查提供商侧清理结果。
