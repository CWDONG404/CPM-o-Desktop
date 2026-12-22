#!/usr/bin/env bash
# ============================================================
# make-icons.sh —— 由图标源重新生成全部应用图标
#
#   bash desktop/scripts/make-icons.sh
#
# 图标源 = desktop/icon/icon-source.png（1024×1024 带透明通道的 CPM-o Desktop 小钢炮图标），
# 原图另存一份 icon-source-square.png（供需要独立使用方版图标的场合，本脚本不读它）。
# 流程：icon-source.png →（原样当 1024）→ icon-1024.png → npx tauri icon →
# desktop/src-tauri/icons/*（含 icon.icns / icon.ico）。
#
# 换图标只要替换 icon-source.png 再跑一次本脚本；icon-1024.png 与 icons/* 都提交进仓库，
# 平时构建不需要本脚本。icon.ico 同时是 Windows 安装器图标（见 desktop/ci/windows/installer.nsi）。
#
# 历史：2026-12-21 之前图标源是矢量的 icon/icon-source.svg，靠 Chrome headless 栅格化
# （不用 qlmanage：它渲 SVG 会铺一层不透明白底，圆角外面变白方角，Dock 里一眼看得出）。
# 那条路随 SVG 源一起删了——留着会让「PNG 不在时静默生成停用的旧图标」成为可能；
# 要找回矢量源看提交 30a15c8a 的 desktop/icon/icon-source.svg。
# ============================================================
set -euo pipefail
# shellcheck source=lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

SRC_PNG="${DESKTOP_DIR}/icon/icon-source.png"
PNG="${DESKTOP_DIR}/icon/icon-1024.png"
ICONS="${DESKTOP_DIR}/src-tauri/icons"

tmp="$(mktemp -d /tmp/cpm-icon.XXXXXX)"
trap 'rm -rf "${tmp}"' EXIT

[ -f "${SRC_PNG}" ] || die "找不到图标源文件：${SRC_PNG}"
dims="$(sips -g pixelWidth -g pixelHeight -g hasAlpha "${SRC_PNG}" | awk '/pixelWidth|pixelHeight|hasAlpha/{print $2}' | tr '\n' ' ')"
[ "${dims}" = "1024 1024 yes " ] || die "图标源不是 1024×1024 带透明通道的 PNG（宽 高 透明通道 = ${dims}）：${SRC_PNG}"
info "图标源 ${SRC_PNG##*/} → ${PNG##*/}"
cp "${SRC_PNG}" "${PNG}"
ok "已写 ${PNG}"

info "npx tauri icon → ${ICONS}"
(cd "${DESKTOP_DIR}" && npx --no-install tauri icon "${PNG}" -o "${ICONS}" >"${tmp}/tauri-icon.log" 2>&1) \
  || { cat "${tmp}/tauri-icon.log" >&2; die "tauri icon 失败"; }
# 只出 macOS：Windows 商店 / Android / iOS 的产物不进仓库。
rm -rf "${ICONS}/android" "${ICONS}/ios" "${ICONS}"/Square*Logo.png "${ICONS}/StoreLogo.png"
[ -f "${ICONS}/icon.icns" ] || die "没有生成 icon.icns"
ok "图标已更新：$(cd "${ICONS}" && ls | tr '\n' ' ')"
