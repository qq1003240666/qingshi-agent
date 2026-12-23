#!/usr/bin/env bash
# 青史 Agent 安装入口（macOS / Linux）。
#
# 这一层只做一件事：确保有能用的 Node，然后把活交给 scripts/install.mjs。
# 真正的安装逻辑都在 install.mjs 里，和 Windows 共用同一份代码。
#
# 用法：
#   bash scripts/install.sh
#   bash scripts/install.sh --dry-run
#   bash scripts/install.sh --dir ~/qingshi-agent
#
# 参数会原样传给 install.mjs（--dir / --client / --no-clients / --version / --dsh 等）。
#
# 关于自动装 Node：默认只打印命令，不擅自动用 sudo。
# 确实想让它装，加 --install-node（会调用系统包管理器，可能要求输入密码）。
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_JS="$SCRIPT_DIR/install.mjs"
MIN_MAJOR=22
MIN_MINOR=4

if [ ! -f "$INSTALL_JS" ]; then
  echo "找不到 $INSTALL_JS —— 请确认这个脚本在 scripts 目录里。" >&2
  exit 1
fi

node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  local version major minor
  version="$(node -v 2>/dev/null | sed 's/^v//')"
  [ -n "$version" ] || return 1
  major="$(echo "$version" | cut -d. -f1)"
  minor="$(echo "$version" | cut -d. -f2)"
  [ "$major" -gt "$MIN_MAJOR" ] && return 0
  [ "$major" -eq "$MIN_MAJOR" ] && [ "$minor" -ge "$MIN_MINOR" ] && return 0
  return 1
}

print_node_help() {
  echo ""
  echo "需要 Node.js >= $MIN_MAJOR.$MIN_MINOR，当前是：$(node -v 2>/dev/null || echo '没有安装')"
  echo "任选一种装法："
  if [ "$(uname -s)" = "Darwin" ]; then
    echo "  brew install node"
  else
    echo "  Debian/Ubuntu:  sudo apt-get install -y nodejs npm"
    echo "  Fedora:         sudo dnf install -y nodejs npm"
    echo "  Arch:           sudo pacman -S nodejs npm"
    echo "  或者用 nvm:     curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash && nvm install 22"
  fi
  echo ""
  echo "装好之后重新运行：bash $0"
}

INSTALL_NODE=0
ARGS=()
for arg in "$@"; do
  case "$arg" in
    --install-node) INSTALL_NODE=1 ;;
    *) ARGS+=("$arg") ;;
  esac
done

if ! node_ok; then
  if [ "$INSTALL_NODE" -ne 1 ]; then
    print_node_help
    echo "（不想手动装的话，加 --install-node 让脚本调用系统包管理器安装）"
    exit 1
  fi

  echo "尝试用系统包管理器安装 Node.js ……"
  if [ "$(uname -s)" = "Darwin" ] && command -v brew >/dev/null 2>&1; then
    brew install node
  elif command -v apt-get >/dev/null 2>&1; then
    sudo apt-get update && sudo apt-get install -y nodejs npm
  elif command -v dnf >/dev/null 2>&1; then
    sudo dnf install -y nodejs npm
  elif command -v pacman >/dev/null 2>&1; then
    sudo pacman -S --noconfirm nodejs npm
  else
    echo "没找到可用的包管理器。" >&2
    print_node_help
    exit 1
  fi

  if ! node_ok; then
    print_node_help
    exit 1
  fi
  echo "Node 已就绪：$(node -v)"
fi

exec node "$INSTALL_JS" "${ARGS[@]+"${ARGS[@]}"}"
