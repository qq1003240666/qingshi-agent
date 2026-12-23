#!/usr/bin/env bash
# 青史 Agent 卸载入口（macOS / Linux）。
#
# 真实逻辑在 scripts/uninstall.mjs（依据安装时写下的 install.json 精确回滚），
# 这一层只负责找到 node 并透传参数。
#
# 用法：
#   bash scripts/uninstall.sh
#   bash scripts/uninstall.sh --purge
#   bash scripts/uninstall.sh --purge --purge-credentials
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UNINSTALL_JS="$SCRIPT_DIR/uninstall.mjs"

if [ ! -f "$UNINSTALL_JS" ]; then
  echo "找不到 $UNINSTALL_JS —— 请确认这个脚本在 scripts 目录里。" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "需要 Node.js 才能执行卸载。装好 Node 后再运行：bash $0" >&2
  exit 1
fi

exec node "$UNINSTALL_JS" "$@"
