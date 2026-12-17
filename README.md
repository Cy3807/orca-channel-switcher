# Orca Channel Switcher（Orca 渠道切换）

在 [Orca](https://orca.dev) 右侧边栏免重启管理 **Codex (OpenAI)**、**Claude Code**、**Grok (xAI)** 的 API 渠道，切换 **Antigravity** 托管账号，并提供余额监测、花费账本、最近 100 条命中记录与内置生图 / 生视频 MCP。

- 无需构建，要求 **Orca >= 1.4.300**（支持 macOS / Windows / Linux）
- 所有 API Key 保存在 Orca 加密密钥库，反代仅监听 `127.0.0.1:15729`

## 一键安装

### 从零安装并接入 MCBase

把对应命令交给目标电脑上能运行终端的 Agent，或自行执行。脚本按需安装 Orca 和 Codex CLI，并打开「渠道切换」。在面板点「在 MCBase 授权」，用自己的 MCBase 账号登录并确认一次。

**macOS / Linux**

```bash
curl -fsSL https://ai.mcbase.net/guide/install.sh | bash -s -- --mcbase
```

**Windows PowerShell**

```powershell
& ([scriptblock]::Create((irm https://ai.mcbase.net/guide/install.ps1))) -McbaseSetup
```

完成后可直接使用 Codex。账号可用的聊天、生图和生视频分组会自动配置，媒体工具使用 Orca 全局 MCP，已完成的生成会进入插件账本。API Key 由插件直接存入 Orca 密钥库。

### 已有 Orca，只安装插件

先打开 **Orca** 客户端，然后在终端中执行对应命令：

**macOS / Linux**

```bash
curl -fsSL https://raw.githubusercontent.com/Cy3807/orca-channel-switcher/main/scripts/install.sh | bash
```

**Windows PowerShell**

```powershell
irm https://raw.githubusercontent.com/Cy3807/orca-channel-switcher/main/scripts/install.ps1 | iex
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
- **未登录自动关闭官方直连**：插件实时检测本机官方账号登录状态（Codex `auth.json`、Claude 账号 / Keychain / Orca 托管账号、Grok 凭据）。未登录时自动关闭「官方直连（账号登录）」，强制使用其他 API 渠道作为默认，并自动把首个新增 API 渠道设为默认主力。
- **cc-switch 风格聚合与后缀路由**：
  - `#1 默认` 渠道使用原生裸模型名（已登录官方直连作 `#1` 时，原生 OAuth + WebSocket 101 透传，绝不静默切走）。
  - `#2+` 叠加渠道自动带 ASCII 后缀（如 `-fast`），支持自定义后缀与「仅保留模型」白名单，在 Codex 模型下拉框中直接共存。
- **一键接入与热切**：点设置齿轮中的「一键接入」即可将 `~/.codex/config.toml` 或 `~/.claude/settings.json` 指向本机反代（首次自动备份，随时可「还原」）；渠道间切换与故障转移（429/5xx/超时 30 秒冷却）即时生效，无需重启 Orca。

### 2. 余额监测、花费记录与最近 100 条命中
- **余额监测**：自动查询 Sub2API（`/v1/usage`）与 New API / One API 兼容站点余额，同站不重复累加，支持自定义低余额标红预警。
- **花费记录**：通过本机反代解析 SSE / JSON 响应中的 Token 与缓存命中率，按今日 / 近 7 天 / 全部汇总本地明细。
- **最近命中**：独立一级导航页，按平台保留最近 **100 条**请求记录（状态码、耗时、模型名、故障转移轨迹与估算花费）。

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
