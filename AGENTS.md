# GPT 模型适配器

私人 Fork。仅在 `private/gpt-adapter` 分支维护，经用户授权后只推送到私有 `origin`（`OMSociety/dsh-gpt-adapter`）。`upstream` 只读，不公开、不发版、不上架。`v1.0.0` 是上游基线的标签，不代表本分支已发版。保留上游 MIT 署名。

## 接口边界

- 只处理当前会话明确授权的 `gpt-6.3-astra` 原生音视频。按路由 ID、模型、协议、端点、账号和开关校验，拒绝场景必须验证零读取、零上传。文件句柄、路径文字和摘要本身不构成附件授权。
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
