param(
  [string]$Repo = $(if ($env:ORCA_SWITCHER_REPO) { $env:ORCA_SWITCHER_REPO } else { "Cy3807/orca-channel-switcher" }),
  [string]$Ref = $(if ($env:ORCA_SWITCHER_REF) { $env:ORCA_SWITCHER_REF } else { "" }),
  [string]$ArchiveUrl = $(if ($env:ORCA_SWITCHER_ARCHIVE_URL) { $env:ORCA_SWITCHER_ARCHIVE_URL } else { "" }),
  [switch]$NoApprove,
  [switch]$McbaseSetup,
  [string]$PluginFolder
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

if ($McbaseSetup -and -not $Ref -and -not $PluginFolder) {
  $Ref = "v0.5.0"
  if (-not $ArchiveUrl -and $Repo -eq "Cy3807/orca-channel-switcher") {
    $ArchiveUrl = "https://ai.mcbase.net/guide/orca-channel-switcher-v0.5.0.zip"
  }
}
if (-not $ArchiveUrl) {
  $ArchiveUrl = if ($Ref) { "https://github.com/$Repo/archive/$Ref.zip" } else { "https://github.com/$Repo/archive/refs/heads/main.zip" }
}
$InstallSource = if ($Ref) { "$Repo@$Ref" } else { $Repo }
if ($PluginFolder) { $InstallSource = $PluginFolder }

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
if ($McbaseSetup) {
  $arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
  if ($arch -notin @("Arm64", "X64")) { Fail "当前 CPU 架构没有 Orca 桌面安装包" }
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ("mcbase-orca-" + [guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    if (-not $OrcaBin) {
      Write-Info "安装 Orca 桌面客户端"
      $asset = if ($arch -eq "Arm64") { "orca-windows-setup-arm64.exe" } else { "orca-windows-setup.exe" }
      $installer = Join-Path $tmp "OrcaSetup.exe"
      Invoke-WebRequest -Uri "https://github.com/stablyai/orca/releases/latest/download/$asset" -OutFile $installer -UseBasicParsing
      $process = Start-Process -FilePath $installer -ArgumentList "/S" -Wait -PassThru
      if ($process.ExitCode -ne 0) { Fail "Orca 安装程序退出码：$($process.ExitCode)" }
      $OrcaBin = Find-OrcaCli
    }
    $codexDir = Join-Path $env:LOCALAPPDATA "Programs\MCBaseCodex"
    $codexBin = Join-Path $codexDir "codex.exe"
    if (-not (Get-Command codex -ErrorAction SilentlyContinue) -and -not (Test-Path -LiteralPath $codexBin)) {
      Write-Info "安装 Codex CLI"
      $triple = if ($arch -eq "Arm64") { "aarch64-pc-windows-msvc" } else { "x86_64-pc-windows-msvc" }
      Invoke-WebRequest -Uri "https://github.com/openai/codex/releases/latest/download/codex-$triple.exe" -OutFile (Join-Path $tmp "codex.exe") -UseBasicParsing
      New-Item -ItemType Directory -Path $codexDir -Force | Out-Null
      Move-Item -Path (Join-Path $tmp "codex.exe") -Destination $codexBin
    }
    if (Test-Path -LiteralPath $codexBin) {
      $env:Path = "$codexDir;$env:Path"
      $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
      if (($userPath -split ";") -notcontains $codexDir) {
        [Environment]::SetEnvironmentVariable("Path", ("$userPath;$codexDir".Trim(";")), "User")
      }
    }
  } finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  }
}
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

if ($McbaseSetup -and (Invoke-Orca @("plugin", "list", "--json")).Code -ne 0) {
  Invoke-Orca @("open") | Out-Null
  for ($attempt = 0; $attempt -lt 45; $attempt++) {
    if ((Invoke-Orca @("plugin", "list", "--json")).Code -eq 0) { break }
    Start-Sleep -Seconds 1
  }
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

if ($McbaseSetup) {
  $orcaHome = Join-Path $env:USERPROFILE ".orca"
  New-Item -ItemType Directory -Path $orcaHome -Force | Out-Null
  New-Item -ItemType File -Path (Join-Path $orcaHome "mcbase-setup-pending") -Force | Out-Null
}
Write-Info "正在从 $InstallSource 安装渠道切换插件..."
$result = Install-Target $InstallSource
if ($result.Pending) { exit 0 }

if (-not $result.Ok) {
  Write-Warn "Git 方式安装失败，自动切换为压缩包方式安装..."
  $tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("orca-channel-switcher-" + [guid]::NewGuid().ToString("N"))
  $zipFile = Join-Path $tempDir "plugin.zip"
  $cacheRoot = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { $env:USERPROFILE }
  $cacheDir = Join-Path $cacheRoot "orca-channel-switcher"
  try {
    New-Item -ItemType Directory -Path $tempDir -Force | Out-Null
    Invoke-WebRequest -Uri $ArchiveUrl -OutFile $zipFile -UseBasicParsing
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
if ($McbaseSetup) {
  Write-Ok "到 Orca 的「渠道切换」面板，在 MCBase 登录并确认授权。"
} else {
  Write-Ok "请在 Orca 右侧边栏点击闪电图标「渠道切换」，添加 API 渠道并点击设置按钮「一键接入」。"
}
