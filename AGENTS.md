# GPT 模型适配器

独立私有仓库。仅在 `main` 分支维护，经用户授权后只推送到私有 `origin`（`OMSociety/dsh-gpt-adapter`）。不公开、不发版、不上架。`v1.0.0` 是上游基线的本地标签，不代表本项目已发版。保留上游 MIT 署名。

## 接口边界

- 仅为当前会话已开启的 `gpt-6.3-astra` 线路处理音视频。`read_audio` 和 `read_video` 允许助手自主选取本机文件，按 `read_image` 的本机流程使用会话工作目录和宿主文件系统。文件句柄、路径文字和摘要本身不会触发读取或转发。校验路由 ID、模型、协议、端点、账号和开关，准入拒绝时验证零读取、零上传。
- 宿主升级后先查 `cordis_inspect` 与安装版源码。重点核对 `agent/pre-step`、`llm/stream`、文件投影、`PiAiAdapter.streamWithSnapshot` 和 SDK 的最终请求。不要修改宿主安装文件。
- 仅用独立配置和模拟网络验证。修改在用配置、向真实提供商发送文件或产生费用需另获授权。

## 本地验收

在仓库根目录使用 Node 24 和支持 `fd`、`libmp3lame` 的 FFmpeg：

```powershell
npm test --offline
git diff --check
npm pack --offline --ignore-scripts
```

在 DSH 提供安装路径环境变量的独立 PowerShell 进程中运行桌面协议检查：

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
& $env:DSH_NODE_EXECUTABLE test/desktop-check.mjs
```

对照 [本地验证记录](docs/TESTING.md) 核验配置持久化、工具可见性、请求内容和卸载还原。安装包不得包含样例媒体、测试脚本或私人交接材料。
