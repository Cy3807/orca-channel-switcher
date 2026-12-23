param(
  [string]$Repo = $(if ($env:ORCA_SWITCHER_REPO) { $env:ORCA_SWITCHER_REPO } else { "Cy3807/orca-channel-switcher" }),
  [string]$Ref = $(if ($env:ORCA_SWITCHER_REF) { $env:ORCA_SWITCHER_REF } else { "" }),
  [string]$ArchiveUrl = $(if ($env:ORCA_SWITCHER_ARCHIVE_URL) { $env:ORCA_SWITCHER_ARCHIVE_URL } else { "" }),
  [switch]$NoApprove
)

$ErrorActionPreference = "Stop"
# The progress bar slows Windows PowerShell 5.1 downloads many times over.
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

if (-not $ArchiveUrl) {
  $ArchiveUrl = "https://github.com/$Repo/archive/refs/heads/main.zip"
}
$InstallSource = if ($Ref) { "$Repo@$Ref" } else { $Repo }

function Write-Info($Message) { Write-Host "[orca-channel-switcher] $Message" -ForegroundColor Cyan }
function Write-Ok($Message)   { Write-Host "[orca-channel-switcher] $Message" -ForegroundColor Green }
function Write-Warn($Message) { Write-Host "[orca-channel-switcher] $Message" -ForegroundColor Yellow }
function Fail($Message) {
  Write-Host "[orca-channel-switcher] $Message" -ForegroundColor Red
  exit 1
}

function Find-OrcaCli {
  $candidates = @()
  if ($env:ORCA_CLI_COMMAND) { $candidates += $env:ORCA_CLI_COMMAND }
  foreach ($cmdName in @("orca.exe", "orca")) {
    $cmd = Get-Command $cmdName -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { $candidates += $cmd.Source }
  }
  if ($env:LOCALAPPDATA) {
    $candidates += @(
      (Join-Path $env:LOCALAPPDATA "Programs\Orca\resources\bin\orca.exe"),
      (Join-Path $env:LOCALAPPDATA "Programs\orca\resources\bin\orca.exe"),
      (Join-Path $env:LOCALAPPDATA "Programs\Orca\resources\bin\orca.cmd"),
      (Join-Path $env:LOCALAPPDATA "Programs\orca\resources\bin\orca.cmd")
    )
  }
  if ($env:ProgramFiles) {
    $candidates += @(
      (Join-Path $env:ProgramFiles "Orca\resources\bin\orca.exe"),
      (Join-Path $env:ProgramFiles "Orca\resources\bin\orca.cmd")
    )
  }
  if ($env:USERPROFILE) {
    $candidates += (Join-Path $env:USERPROFILE ".orca\bin\orca.exe")
  }
  foreach ($candidate in ($candidates | Select-Object -Unique)) {
    if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
      return $candidate
    }
  }
  return $null
}

$OrcaBin = Find-OrcaCli
if (-not $OrcaBin) {
  Fail "未找到 Orca CLI。请先下载并打开 Orca：https://orca.dev"
}
Write-Info "检测到 Orca CLI: $OrcaBin"

function Invoke-Orca {
  param([string[]]$Arguments)
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $output = & $OrcaBin @Arguments 2>&1 | Out-String
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevPref
  }
  return [PSCustomObject]@{ Output = $output; Code = $code }
}

$sys = Invoke-Orca @("plugin", "system", "on", "--json")
if ($sys.Code -ne 0) {
  Fail "无法连接到 Orca，请先打开 Orca 桌面客户端后重新运行此脚本。"
}
Write-Info "已开启 Orca 插件系统"

function Extract-Fingerprint([string]$Text) {
  if ($Text -match 'ap1-[A-Za-z0-9._-]+') { return $Matches[0] }
  return $null
}

function Extract-PluginKey([string]$Text) {
  if ($Text -match '"pluginKey"\s*:\s*"([^"]+)"') { return $Matches[1] }
  return $null
}

function Install-Target([string]$Target) {
  $res = Invoke-Orca @("plugin", "install", $Target, "--json")
  if ($res.Code -eq 0) {
    return [PSCustomObject]@{ Ok = $true; Pending = $false; PluginKey = (Extract-PluginKey $res.Output) }
  }
  if ($res.Code -eq 3) {
    $fp = Extract-Fingerprint $res.Output
    if (-not $fp) {
      Write-Warn $res.Output
      return [PSCustomObject]@{ Ok = $false; Pending = $false; PluginKey = $null }
    }
    Write-Info "插件请求以下本机能力：本机反代 (127.0.0.1:15729)、独立加密密钥库、工作区读取、Agent 启动 Hook、内置媒体 MCP"
    if ($NoApprove) {
      Write-Warn "已跳过自动批准。请手动执行以下命令完成安装："
      Write-Host "  `"$OrcaBin`" plugin install `"$Target`" --approve `"$fp`""
      return [PSCustomObject]@{ Ok = $true; Pending = $true; PluginKey = $null }
    }
    Write-Info "正在使用审批指纹 ($fp) 完成安装..."
    $approved = Invoke-Orca @("plugin", "install", $Target, "--approve", $fp, "--json")
    if ($approved.Code -eq 0) {
      return [PSCustomObject]@{ Ok = $true; Pending = $false; PluginKey = (Extract-PluginKey $approved.Output) }
    }
    Write-Warn $approved.Output
    return [PSCustomObject]@{ Ok = $false; Pending = $false; PluginKey = $null }
  }
  Write-Warn $res.Output
  return [PSCustomObject]@{ Ok = $false; Pending = $false; PluginKey = $null }
}

$existing = (Invoke-Orca @("plugin", "list")).Output
if ($existing -match 'local\.channel-switcher') {
  Write-Warn "检测到已安装本地开发版 local.channel-switcher，为避免端口 15729 冲突，建议按需在 Orca 中停用或卸载旧版。"
}

Write-Info "正在从 $InstallSource 安装渠道切换插件..."
$result = Install-Target $InstallSource
if ($result.Pending) { exit 0 }

if (-not $result.Ok) {
  Write-Warn "Git 方式安装失败，自动切换为压缩包方式安装..."
  # Same drive as the install folder, so Move-Item works in Windows PowerShell 5.1.
  $cacheRoot = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { $env:USERPROFILE }
  $tempDir = Join-Path $cacheRoot ("orca-channel-switcher-" + [guid]::NewGuid().ToString("N"))
  $zipFile = Join-Path $tempDir "plugin.zip"
  $cacheDir = Join-Path $cacheRoot "orca-channel-switcher"
  try {
    New-Item -ItemType Directory -Path $tempDir -Force | Out-Null
    $curl = Get-Command curl.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($curl) {
      & $curl.Source -fL --progress-bar --ssl-no-revoke --retry 2 --connect-timeout 15 --speed-limit 1 --speed-time 30 -o $zipFile $ArchiveUrl
      if ($LASTEXITCODE -ne 0) { throw "curl $LASTEXITCODE" }
    } else {
      Invoke-WebRequest -Uri $ArchiveUrl -OutFile $zipFile -UseBasicParsing
    }
    Expand-Archive -Path $zipFile -DestinationPath $tempDir -Force
    $manifest = Get-ChildItem -Path $tempDir -Filter "orca-plugin.json" -Recurse | Select-Object -First 1
    if (-not $manifest) { Fail "压缩包内未找到 orca-plugin.json" }
    if (Test-Path -LiteralPath $cacheDir) {
      Remove-Item -LiteralPath $cacheDir -Recurse -Force
    }
    Move-Item -Path $manifest.Directory.FullName -Destination $cacheDir -Force
  } catch {
    Fail "下载或解压插件压缩包失败：$ArchiveUrl`n$($_.Exception.Message)"
  } finally {
    if (Test-Path -LiteralPath $tempDir) {
      Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
  }

  $result = Install-Target $cacheDir
  if ($result.Pending) { exit 0 }
  if (-not $result.Ok) {
    Fail "插件安装失败，请检查 Orca 版本是否 >= 1.4.300。"
  }
}

$pluginKey = if ($result.PluginKey) { $result.PluginKey } else { "cy3807.channel-switcher" }
Invoke-Orca @("plugin", "open", $pluginKey) | Out-Null

Write-Ok "安装完成！插件已启用 ($pluginKey)。"
Write-Ok "请在 Orca 右侧边栏点击闪电图标「渠道切换」，添加 API 渠道并点击设置按钮「一键接入」。"
