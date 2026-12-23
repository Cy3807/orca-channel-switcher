# Orca Channel Switcher（Orca 渠道切换）

在 [Orca](https://orca.dev) 右侧边栏免重启管理 **Codex (OpenAI)**、**Claude Code**、**Grok (xAI)** 的 API 渠道，切换 **Antigravity** 托管账号，并提供余额监测、花费账本、最近 100 条命中记录与内置生图 / 生视频 MCP。

- 无需构建，要求 **Orca >= 1.4.300**（支持 macOS / Windows / Linux）
- 所有 API Key 保存在 Orca 加密密钥库，反代仅监听 `127.0.0.1:15729`

## 一键安装

先打开 **Orca** 客户端，然后在终端中执行对应命令：

### macOS / Linux

```bash
curl -fsSL https://raw.githubusercontent.com/Cy3807/orca-channel-switcher/main/scripts/install.sh | bash
```

### Windows（CMD 或 PowerShell）

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://raw.githubusercontent.com/Cy3807/orca-channel-switcher/main/scripts/install.ps1 | iex"
```

> 如需先手动核对权限再安装，macOS/Linux 可改为下载后加 `--no-approve`，Windows 可在脚本参数中传 `-NoApprove`，或直接使用 Orca 原生命令：
>
> ```bash
> orca plugin system on
> orca plugin install Cy3807/orca-channel-switcher
> ```

## 核心功能

### 1. 多平台 API 渠道与聚合路由
- 支持 **Codex (OpenAI)**、**Claude Code**、**Grok (xAI)**，按「全局默认」或「当前工作区独立」配置路由。
- **接入 Orca 原生登录并锁定未登录官方直连**：插件通过 Orca 原生账号体系（`orca account list` / `orca account add --agent codex`）与本机凭据实时检测官方账号状态。未登录时自动锁定「官方直连（账号登录）」不可选择，在面板内点击「登录解锁」完成 Orca 原生 Codex 登录后自动解锁；同时自动把首个新增 API 渠道设为默认主力。
- **cc-switch 风格聚合与后缀路由**：
  - `#1 默认` 渠道使用原生裸模型名（已登录官方直连作 `#1` 时，原生 OAuth + WebSocket 101 透传，绝不静默切走）。
  - `#2+` 叠加渠道自动带 ASCII 后缀（如 `-fast`），支持自定义后缀与「仅保留模型」白名单，在 Codex 模型下拉框中直接共存。
- **一键接入与热切**：点设置齿轮中的「一键接入」即可将 `~/.codex/config.toml` 或 `~/.claude/settings.json` 指向本机反代（首次自动备份，随时可「还原」）；渠道间切换与故障转移（429/5xx/超时 30 秒冷却）即时生效，无需重启 Orca。

### 2. 余额监测、花费记录、最近 100 条命中与速率/缓存监控
- **余额监测**：自动查询 Sub2API（`/v1/usage`）与 New API / One API 兼容站点余额，同站不重复累加，支持自定义低余额标红预警。
- **花费记录**：通过本机反代解析 SSE / JSON 响应中的 Token 与缓存命中率，按今日 / 近 7 天 / 全部汇总本地明细。
- **最近命中**：独立一级导航页，按平台保留最近 **100 条**请求记录（状态码、耗时、模型名、故障转移轨迹与估算花费）。
- **速率与缓存**：自动读取本机 Codex、Claude Code、Antigravity 会话日志与插件自身 HTTP 账本，实时展示**当前对话**（及今日 / 7天 / 30天 / 全部）的真实 `tok/s` 与缓存命中率（无回归估算）；状态栏合并显示 `渠道 · tok/s · 缓存%`（官方直连简写为 `官方`），支持在设置中开关与一键导出 CSV。

### 3. 托管账号与内置媒体 MCP
- **Antigravity**：一键查看与切换 Orca 托管的 Google 账号。
- **生图 / 生视频 MCP**：内置 `channel-switcher-media`（`http://127.0.0.1:15729/mcp`），向 Agent 暴露 `list_media_channels`、`generate_image`、`edit_image`、`generate_video`、`fetch_video`，支持多渠道故障转移、OpenAI Images / Gemini 原生 / Chat Completions 生图，以及异步视频轮询与 `job_id` 断点补取。

## 开发与验证

```bash
orca plugin types . --json
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin inspect . --json
```

## License

[MIT](./LICENSE)
