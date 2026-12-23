#!/usr/bin/env bash
set -euo pipefail

REPO="${ORCA_SWITCHER_REPO:-Cy3807/orca-channel-switcher}"
REF="${ORCA_SWITCHER_REF:-}"
FALLBACK_ARCHIVE_URL="${ORCA_SWITCHER_ARCHIVE_URL:-https://github.com/${REPO}/archive/refs/heads/main.tar.gz}"
AUTO_APPROVE="${ORCA_SWITCHER_AUTO_APPROVE:-1}"
INSTALL_SOURCE="$REPO"
if [ -n "$REF" ]; then
  INSTALL_SOURCE="${REPO}@${REF}"
fi

for arg in "$@"; do
  case "$arg" in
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
    "$(command -v orca 2>/dev/null || true)"
    "/Applications/Orca.app/Contents/Resources/bin/orca"
    "/opt/homebrew/bin/orca"
    "/usr/local/bin/orca"
    "${HOME}/.local/bin/orca"
  )
  local c
  for c in "${candidates[@]}"; do
    if [ -n "$c" ] && [ -x "$c" ]; then
      printf '%s\n' "$c"
      return 0
    fi
  done
  return 1
}

ORCA_BIN="$(find_orca || true)"
if [ -z "$ORCA_BIN" ]; then
  die "未找到 Orca CLI。请先下载并打开 Orca：https://orca.dev"
fi
info "检测到 Orca CLI: $ORCA_BIN"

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

info "正在从 ${INSTALL_SOURCE} 安装渠道切换插件..."
if install_from_target "$INSTALL_SOURCE"; then RC=0; else RC=$?; fi

if [ "$RC" -eq 3 ]; then
  exit 0
fi

if [ "$RC" -ne 0 ]; then
  warn "Git 方式安装失败，自动切换为压缩包方式安装..."
  CACHE_DIR="${HOME}/.orca/channel-switcher-src"
  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "$TMP_DIR"' EXIT

  curl -fL --progress-bar --retry 2 --connect-timeout 15 --speed-limit 1 --speed-time 30 "$FALLBACK_ARCHIVE_URL" -o "$TMP_DIR/plugin.tar.gz" \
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
ok "请在 Orca 右侧边栏点击闪电图标「渠道切换」，添加 API 渠道并点击设置按钮「一键接入」。"
