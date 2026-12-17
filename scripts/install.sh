#!/usr/bin/env bash
set -euo pipefail

REPO="${ORCA_SWITCHER_REPO:-Cy3807/orca-channel-switcher}"
REF="${ORCA_SWITCHER_REF:-}"
FALLBACK_ARCHIVE_URL="${ORCA_SWITCHER_ARCHIVE_URL:-}"
AUTO_APPROVE="${ORCA_SWITCHER_AUTO_APPROVE:-1}"
MCBASE=0
PLUGIN_FOLDER=
APP_DIR="${HOME}/.local/share/mcbase-orca/Orca.AppDir"
MAC_APP="${HOME}/Applications/Orca.app"
INSTALL_SOURCE="$REPO"
if [ -n "$REF" ]; then
  INSTALL_SOURCE="${REPO}@${REF}"
fi

for arg in "$@"; do
  case "$arg" in
    --mcbase) MCBASE=1 ;;
    --plugin-folder=*) PLUGIN_FOLDER="${arg#*=}" ;;
    --no-approve) AUTO_APPROVE=0 ;;
    --repo=*) REPO="${arg#*=}"; INSTALL_SOURCE="$REPO" ;;
    --ref=*) REF="${arg#*=}"; INSTALL_SOURCE="${REPO}@${REF}" ;;
    --archive-url=*) FALLBACK_ARCHIVE_URL="${arg#*=}" ;;
    --help|-h)
      cat <<'EOF'
Orca 渠道切换插件一键安装脚本 (macOS / Linux)

用法:
  curl -fsSL https://raw.githubusercontent.com/Cy3807/orca-channel-switcher/main/scripts/install.sh | bash

可选参数:
  --mcbase              从零安装 Orca、Codex 和插件，并启动 MCBase 授权
  --no-approve          仅预览权限指纹，不自动附带 --approve 完成安装
  --ref=<tag|branch>    指定安装版本（默认安装最新正式 tag 或 main）
  --archive-url=<url>   指定离线/镜像压缩包兜底地址
EOF
      exit 0
      ;;
  esac
done

info() { printf '\033[1;34m[orca-channel-switcher]\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m[orca-channel-switcher]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[orca-channel-switcher]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m[orca-channel-switcher]\033[0m %s\n' "$*" >&2; exit 1; }

find_orca() {
  local candidates=(
    "${ORCA_CLI_COMMAND:-}"
    "$(command -v orca-ide 2>/dev/null || true)"
    "${APP_DIR}/resources/bin/orca"
    "${APP_DIR}/resources/bin/orca-ide"
    "${MAC_APP}/Contents/Resources/bin/orca"
    "/Applications/Orca.app/Contents/Resources/bin/orca"
    "/opt/homebrew/bin/orca"
    "/usr/local/bin/orca"
    "${HOME}/.local/bin/orca"
  )
  if [ "$(uname -s)" = Darwin ]; then
    candidates+=("$(command -v orca 2>/dev/null || true)")
  fi
  local c
  for c in "${candidates[@]}"; do
    if [ -n "$c" ] && [ -x "$c" ] && [ "$c" != /usr/bin/orca ]; then
      printf '%s\n' "$c"
      return 0
    fi
  done
  return 1
}

bootstrap_orca() (
  local arch tmp release distro
  case "$(uname -m)" in
    arm64|aarch64) arch=arm64 ;;
    x86_64|amd64) arch=x64 ;;
    *) die "当前 CPU 架构没有 Orca 桌面安装包" ;;
  esac
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  release="https://github.com/stablyai/orca/releases/latest/download"
  case "$(uname -s)" in
    Darwin)
      mkdir -p "${HOME}/Applications" "$tmp/mount"
      curl -fLSs --retry 3 "$release/orca-macos-$arch.dmg" -o "$tmp/Orca.dmg"
      hdiutil attach -readonly -nobrowse -mountpoint "$tmp/mount" "$tmp/Orca.dmg" >/dev/null
      trap 'hdiutil detach "$tmp/mount" >/dev/null 2>&1 || true; rm -rf "$tmp"' EXIT
      ditto "$tmp/mount/Orca.app" "$MAC_APP"
      ;;
    Linux)
      distro=orca-linux.AppImage
      if [ "$arch" = arm64 ]; then distro=orca-linux-arm64.AppImage; fi
      curl -fLSs --retry 3 "$release/$distro" -o "$tmp/Orca.AppImage"
      chmod 755 "$tmp/Orca.AppImage"
      (cd "$tmp" && ./Orca.AppImage --appimage-extract >/dev/null)
      mkdir -p "$(dirname "$APP_DIR")"
      mv "$tmp/squashfs-root" "$APP_DIR"
      ;;
    *) die "请使用 macOS、Linux 或 Windows 版安装脚本" ;;
  esac
)

bootstrap_codex() (
  local triple tmp release
  if command -v codex >/dev/null 2>&1 || [ -x "${HOME}/.local/bin/codex" ]; then return; fi
  case "$(uname -s):$(uname -m)" in
    Darwin:arm64) triple=aarch64-apple-darwin ;;
    Darwin:x86_64) triple=x86_64-apple-darwin ;;
    Linux:aarch64|Linux:arm64) triple=aarch64-unknown-linux-musl ;;
    Linux:x86_64|Linux:amd64) triple=x86_64-unknown-linux-musl ;;
    *) die "当前 CPU 架构没有 Codex 安装包" ;;
  esac
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  release="https://github.com/openai/codex/releases/latest/download"
  curl -fLSs --retry 3 "$release/codex-$triple.tar.gz" -o "$tmp/codex.tar.gz"
  tar -xzf "$tmp/codex.tar.gz" -C "$tmp" "codex-$triple"
  mkdir -p "${HOME}/.local/bin"
  install -m 755 "$tmp/codex-$triple" "${HOME}/.local/bin/codex"
)

ORCA_BIN="$(find_orca || true)"
if [ -z "$ORCA_BIN" ] && [ "$MCBASE" -eq 1 ]; then
  info "安装 Orca 桌面客户端"
  bootstrap_orca
  ORCA_BIN="$(find_orca || true)"
fi
if [ -z "$ORCA_BIN" ]; then
  die "未找到 Orca CLI。请先下载并打开 Orca：https://orca.dev"
fi
info "检测到 Orca CLI: $ORCA_BIN"

if [ "$MCBASE" -eq 1 ]; then
  info "检查 Codex CLI"
  bootstrap_codex
  export PATH="${HOME}/.local/bin:$PATH"
  if ! "$ORCA_BIN" plugin list --json >/dev/null 2>&1; then
    if [ "$(uname -s)" = Linux ] && [ -x "$APP_DIR/AppRun" ]; then
      nohup "$APP_DIR/AppRun" >"${APP_DIR%/*}/orca-startup.log" 2>&1 </dev/null &
    else
      "$ORCA_BIN" open >/dev/null 2>&1 || true
    fi
    for ((i=0; i<45; i++)); do
      if "$ORCA_BIN" plugin list --json >/dev/null 2>&1; then break; fi
      sleep 1
    done
  fi
  if [ -z "$REF" ] && [ -z "$PLUGIN_FOLDER" ]; then
    REF=v0.5.0
    INSTALL_SOURCE="$REPO@$REF"
    if [ "$REPO" = Cy3807/orca-channel-switcher ]; then
      FALLBACK_ARCHIVE_URL="${FALLBACK_ARCHIVE_URL:-https://ai.mcbase.net/guide/orca-channel-switcher-v0.5.0.tar.gz}"
    fi
  fi
fi
if [ -z "$FALLBACK_ARCHIVE_URL" ]; then
  if [ -n "$REF" ]; then
    FALLBACK_ARCHIVE_URL="https://github.com/${REPO}/archive/${REF}.tar.gz"
  else
    FALLBACK_ARCHIVE_URL="https://github.com/${REPO}/archive/refs/heads/main.tar.gz"
  fi
fi

if ! "$ORCA_BIN" plugin system on --json >/dev/null 2>&1; then
  die "无法连接到 Orca，请先打开 Orca 桌面客户端后重新运行此脚本。"
fi
info "已开启 Orca 插件系统"

extract_fingerprint() {
  printf '%s' "$1" | grep -oE 'ap1-[A-Za-z0-9._-]+' | head -n 1 || true
}

extract_plugin_key() {
  printf '%s' "$1" | grep -oE '"pluginKey"[[:space:]]*:[[:space:]]*"[^"]+"' | head -n 1 | sed -E 's/.*"([^"]+)"/\1/' || true
}

INSTALLED_PLUGIN_KEY=""

install_from_target() {
  local target="$1"
  local out rc fp
  INSTALLED_PLUGIN_KEY=""

  if out="$("$ORCA_BIN" plugin install "$target" --json 2>&1)"; then rc=0; else rc=$?; fi

  if [ "$rc" -eq 0 ]; then
    INSTALLED_PLUGIN_KEY="$(extract_plugin_key "$out")"
    return 0
  fi

  if [ "$rc" -eq 3 ]; then
    fp="$(extract_fingerprint "$out")"
    if [ -z "$fp" ]; then
      warn "$out"
      return 1
    fi
    info "插件请求以下本机能力：本机反代 (127.0.0.1:15729)、独立加密密钥库、工作区读取、Agent 启动 Hook、内置媒体 MCP"
    if [ "$AUTO_APPROVE" != "1" ]; then
      warn "已跳过自动批准。请手动执行以下命令完成安装："
      printf '  "%s" plugin install "%s" --approve "%s"\n' "$ORCA_BIN" "$target" "$fp"
      return 3
    fi
    info "正在使用审批指纹 ($fp) 完成安装..."
    if out="$("$ORCA_BIN" plugin install "$target" --approve "$fp" --json 2>&1)"; then rc=0; else rc=$?; fi
    if [ "$rc" -eq 0 ]; then
      INSTALLED_PLUGIN_KEY="$(extract_plugin_key "$out")"
      return 0
    fi
    warn "$out"
    return "$rc"
  fi

  warn "$out"
  return "$rc"
}

EXISTING_LIST="$("$ORCA_BIN" plugin list 2>/dev/null || true)"
if printf '%s\n' "$EXISTING_LIST" | grep -q 'local\.channel-switcher'; then
  warn "检测到已安装本地开发版 local.channel-switcher，为避免端口 15729 冲突，建议按需在 Orca 中停用或卸载旧版。"
fi

if [ "$MCBASE" -eq 1 ]; then
  mkdir -p "${HOME}/.orca"
  : >"${HOME}/.orca/mcbase-setup-pending"
fi
if [ -n "$PLUGIN_FOLDER" ]; then INSTALL_SOURCE="$PLUGIN_FOLDER"; fi
info "正在从 ${INSTALL_SOURCE} 安装渠道切换插件..."
if install_from_target "$INSTALL_SOURCE"; then RC=0; else RC=$?; fi

if [ "$RC" -eq 3 ]; then
  exit 0
fi

if [ "$RC" -ne 0 ]; then
  [ -z "$PLUGIN_FOLDER" ] || die "无法安装指定的插件目录"
  warn "Git 方式安装失败，自动切换为压缩包方式安装..."
  CACHE_DIR="${HOME}/.orca/channel-switcher-src"
  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "$TMP_DIR"' EXIT

  curl -fsSL "$FALLBACK_ARCHIVE_URL" -o "$TMP_DIR/plugin.tar.gz" \
    || die "下载插件压缩包失败：$FALLBACK_ARCHIVE_URL"
  tar -xzf "$TMP_DIR/plugin.tar.gz" -C "$TMP_DIR"
  EXTRACTED="$(find "$TMP_DIR" -maxdepth 2 -name 'orca-plugin.json' -print -quit | xargs -I{} dirname "{}")"
  [ -n "$EXTRACTED" ] || die "压缩包内未找到 orca-plugin.json"

  rm -rf "$CACHE_DIR"
  mkdir -p "$(dirname "$CACHE_DIR")"
  mv "$EXTRACTED" "$CACHE_DIR"

  if install_from_target "$CACHE_DIR"; then RC=0; else RC=$?; fi
  if [ "$RC" -eq 3 ]; then
    exit 0
  fi
  [ "$RC" -eq 0 ] || die "插件安装失败，请检查 Orca 版本是否 >= 1.4.300。"
fi

PLUGIN_KEY="${INSTALLED_PLUGIN_KEY:-cy3807.channel-switcher}"
"$ORCA_BIN" plugin open "$PLUGIN_KEY" >/dev/null 2>&1 || true

ok "安装完成！插件已启用 (${PLUGIN_KEY})。"
if [ "$MCBASE" -eq 1 ]; then
  ok "到 Orca 的「渠道切换」面板，在 MCBase 登录并确认授权。"
else
  ok "请在 Orca 右侧边栏点击闪电图标「渠道切换」，添加 API 渠道并点击设置按钮「一键接入」。"
fi
