#!/usr/bin/env bash
# ============================================================
# run-fake.sh —— 用假 sidecar 单独测桌面壳（不需要 payload / 签名）
#
#   bash desktop/dev/run-fake.sh [FAKE_MODE] [--rebuild] [--selftest] [--mic] [--grandchild]
#
#   FAKE_MODE 见 fake-sidecar.mjs 顶部注释（ok / fatal / exit / hang / crash-after:N / exit0-after:N / stubborn）
#   --rebuild     重新打 debug .app（改了 main.rs / splash 之后）
#   --build-only  只打 debug .app（放到 target/debug/app.noindex/），不启动
#   --incomplete  不给壳传 CPM_DESKTOP_NODE / ENTRY / PAYLOAD：debug .app 本身就没有 cpm-node 与 Resources/app，
#                 等同用户误开了 target/ 下的构建中间产物 → 「安装包不完整」错误态
#   --selftest    打开「编辑菜单」自测（CPM_DESKTOP_SELFTEST_EDIT=1，结果写进 desktop.log 的 [selftest] 行）
#   --mic         页面加载后自动调用 getUserMedia({audio:true})（首次会弹系统授权框）
#   --grandchild  假 sidecar 额外拉一个 sleep 子进程（测强杀进程组）
#   --quit=<close|cmd-w|cmd-q>  页面就绪（或进入错误态）后自动退出：点关闭按钮 / 菜单 ⌘W / 菜单 ⌘Q
#   --retry[=N]   进入错误态后自动点「重试/重启」，最多 N 次（默认 1；走真实 IPC）。按钮禁用 / 隐藏时改为直接 invoke，验证壳侧拒绝
#   --click=<id>  进入错误态后点一次启动页上的按钮（open-download / open-logs …）
#   --no-open     壳的 open（浏览器 / Finder / 下载页）只记日志不真打开（自动化回归用）
#   --quit-on-fail 与 --quit 连用：只在错误态下退出（页面就绪时不退）
#   --menu=<id>   页面就绪后触发一次菜单项（about / check-update / reload / open-logs …），看深链跳到哪
#   --snap        每次页面加载 / 进入错误态都存一张 WebKit 截图到 ${FAKE_HOME}/../snap/
#   --wait        等 App 退出再返回（open -W）
#
# 外观（液态玻璃）：
#   --appearance=<standard|glass|none>  假 sidecar 启动时报的外观（none = 不打外观行，模拟旧 sidecar）
#   --scheme=<light|dark|none>          假 sidecar 报的配色明暗（契约 v2；none = 行里不带 appearance 字段，模拟 v1 的 sidecar）
#   --toggles=N[:间隔ms]  就绪后来回切 N 次（默认间隔 150ms）；--toggle-kind=scheme 切的是 light / dark（默认切 glass / standard）
#   --page-reload  假页面像真前端一样：收到的风格与首帧不同就自己整页重载一次（测与壳的重载叠加不循环）
#   --no-native-glass  调试覆盖：当作本机没有原生玻璃开关（CPM_DESKTOP_SELFTEST_NATIVE_GLASS=0；切档不重载页面）
#   --pre-state=<glass|standard>[:dark]  启动前写好数据目录里的 shell-state.json（模拟上次的外观，测「启动即生效」；
#                 不带 :dark 写 v1 的老格式 {"theme":…}，带了写 v2 {"theme":…,"appearance":"dark"}）
#   --appearance-selftest  每次外观重算后断言原生视图层级 / 窗口状态 / 页面里的 __CPM_SHELL_APPEARANCE__
#   --ipc-probe   sidecar 页面上探 Tauri IPC / ACL / drag.js（远端页面能不能用拖动区）
#   --resize      页面就绪后连续改窗口尺寸（和来回切换同时进行）
#   --first-click 首击自测：主窗口不是 key window 时点一下页面里的按钮，这一下要直接生效（CPM_DESKTOP_SELFTEST_FIRST_CLICK=1）
#   --reduce-transparency=<0|1>  调试覆盖系统「减少透明度」；--rt-flip=<ms> 就绪 ms 后翻转一次并发系统通知
#   --reload=<ms> 就绪 ms 后重新加载页面（测页面加载后的状态重放）
#   --material=<liquid-glass|vibrancy|none>  调试强制材质分支（在 macOS 26 上测 13–25 的 vibrancy 回退）
#   --ready-delay=<ms>  假 sidecar 就绪前的延迟（默认 800ms；拉长可看清启动页）
#
# 用 `open -n --env …` 启动 debug 版 .app：TCC 按 App 自己归属（Info.plist 的用途说明生效），
# 数据目录用 /tmp/cpm-desktop-fake/home，不碰 ~/.cpm-harness。
# debug .app 一打出来就从 target/debug/bundle/macos/ 移到 target/debug/app.noindex/：留在 bundle/macos 会被
# Spotlight 收录，出现在 Spotlight / 启动台里被当成正式 App 打开（.noindex 目录 Spotlight 不收录）。
# ============================================================
set -euo pipefail
# shellcheck source=../scripts/lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/scripts/lib.sh"

MODE="ok"; REBUILD=0; SELFTEST=0; MIC=0; GRANDCHILD=0; QUIT=""; RETRY=0; SNAP=0; WAIT=0; QUIT_ON_FAIL=0; MENU=""
BUILD_ONLY=0; INCOMPLETE=0; CLICK=""; NO_OPEN=0
APPEARANCE=""; TOGGLES=""; PRE_STATE=""; APPEARANCE_SELFTEST=0; IPC_PROBE=0; RESIZE=0; FIRST_CLICK=0; REDUCE_T=""; RT_FLIP=""; RELOAD=""
MATERIAL=""; READY_DELAY=""; SCHEME=""; TOGGLE_KIND=""; PAGE_RELOAD=0; NO_NATIVE_GLASS=0
for a in "$@"; do
  case "${a}" in
    --rebuild) REBUILD=1 ;;
    --build-only) BUILD_ONLY=1 ;;
    --incomplete) INCOMPLETE=1 ;;
    --click=*) CLICK="${a#--click=}" ;;
    --no-open) NO_OPEN=1 ;;
    --quit=*) QUIT="${a#--quit=}" ;;
    --retry) RETRY=1 ;;
    --retry=*) RETRY="${a#--retry=}" ;;
    --quit-on-fail) QUIT_ON_FAIL=1 ;;
    --menu=*) MENU="${a#--menu=}" ;;
    --snap) SNAP=1 ;;
    --wait) WAIT=1 ;;
    --selftest) SELFTEST=1 ;;
    --mic) MIC=1 ;;
    --grandchild) GRANDCHILD=1 ;;
    --appearance=*) APPEARANCE="${a#--appearance=}" ;;
    --scheme=*) SCHEME="${a#--scheme=}" ;;
    --toggle-kind=*) TOGGLE_KIND="${a#--toggle-kind=}" ;;
    --page-reload) PAGE_RELOAD=1 ;;
    --no-native-glass) NO_NATIVE_GLASS=1 ;;
    --toggles=*) TOGGLES="${a#--toggles=}" ;;
    --pre-state=*) PRE_STATE="${a#--pre-state=}" ;;
    --appearance-selftest) APPEARANCE_SELFTEST=1 ;;
    --ipc-probe) IPC_PROBE=1 ;;
    --resize) RESIZE=1 ;;
    --first-click) FIRST_CLICK=1 ;;
    --reduce-transparency=*) REDUCE_T="${a#--reduce-transparency=}" ;;
    --rt-flip=*) RT_FLIP="${a#--rt-flip=}" ;;
    --reload=*) RELOAD="${a#--reload=}" ;;
    --material=*) MATERIAL="${a#--material=}" ;;
    --ready-delay=*) READY_DELAY="${a#--ready-delay=}" ;;
    -*) die "未知参数：${a}" ;;
    *) MODE="${a}" ;;
  esac
done

APP="${FAKE_APP_DIR}/${APP_NAME}"
if [ "${REBUILD}" = "1" ] || [ "${BUILD_ONLY}" = "1" ] || [ ! -d "${APP}" ]; then
  info "打 debug 版 .app（tauri build --debug --bundles app）"
  if [ ! -d "${DESKTOP_DIR}/node_modules" ]; then
    (cd "${DESKTOP_DIR}" && npm ci --no-audit --no-fund)
  fi
  # CPM_HOMEPAGE_URL 是产品首页（壳的「打开下载页」按它注入，见 main.rs DOWNLOAD_PAGE）：
  # debug 回归用一个示例地址，既能验「按钮在、点了去这个地址」，又不把任何真实站点写进仓库。
  # 外层已设的值优先（想验「没有下载页」那档就 CPM_HOMEPAGE_URL= 跑）。
  (cd "${DESKTOP_DIR}" && env -u APPLE_ID -u APPLE_PASSWORD -u APPLE_TEAM_ID -u APPLE_SIGNING_IDENTITY \
    CPM_HOMEPAGE_URL="${CPM_HOMEPAGE_URL-${FAKE_HOMEPAGE_URL}}" \
    npx --no-install tauri build --debug --bundles app) || die "tauri build --debug 失败"
  [ -d "${FAKE_APP_BUILT}" ] || die "没有产出 ${FAKE_APP_BUILT}"
  # 立刻移出 bundle/macos（见文件头注释），并注销两个路径上可能已有的登记
  ls_unregister "${FAKE_APP_BUILT}" "${APP}"
  rm -rf "${APP}"; mkdir -p "${FAKE_APP_DIR}"
  mv "${FAKE_APP_BUILT}" "${APP}"
  ls_unregister "${FAKE_APP_BUILT}"
  ok "debug .app → ${APP}"
fi
[ -d "${APP}" ] || die "没有 ${APP}"
[ "${BUILD_ONLY}" = "1" ] && exit 0

NODE_BIN="${CPM_DESKTOP_NODE:-$(command -v node)}"
HOME_DIR="${FAKE_HOME:-/tmp/cpm-desktop-fake/home}"
mkdir -p "${HOME_DIR}"
LOG="${HOME_DIR}/logs/desktop.log"

args=(-n --env "CPM_HARNESS_HOME=${HOME_DIR}" --env "FAKE_MODE=${MODE}")
if [ "${INCOMPLETE}" = "0" ]; then
  args+=(--env "CPM_DESKTOP_NODE=${NODE_BIN}"
    --env "CPM_DESKTOP_ENTRY=${DESKTOP_DIR}/dev/fake-sidecar.mjs"
    --env "CPM_DESKTOP_PAYLOAD=${DESKTOP_DIR}/dev")
fi
[ "${SELFTEST}" = "1" ] && args+=(--env "CPM_DESKTOP_SELFTEST_EDIT=1")
[ -n "${CLICK}" ] && args+=(--env "CPM_DESKTOP_SELFTEST_CLICK=${CLICK}")
[ "${NO_OPEN}" = "1" ] && args+=(--env "CPM_DESKTOP_SELFTEST_NO_OPEN=1")
[ "${MIC}" = "1" ] && args+=(--env "FAKE_QUERY=?auto=mic")
[ "${GRANDCHILD}" = "1" ] && args+=(--env "FAKE_GRANDCHILD=1")
[ -n "${QUIT}" ] && args+=(--env "CPM_DESKTOP_SELFTEST_QUIT=${QUIT}")
[ "${RETRY}" != "0" ] && args+=(--env "CPM_DESKTOP_SELFTEST_RETRY=${RETRY}")
[ "${QUIT_ON_FAIL}" = "1" ] && args+=(--env "CPM_DESKTOP_SELFTEST_QUIT_ON=fail")
[ -n "${MENU}" ] && args+=(--env "CPM_DESKTOP_SELFTEST_MENU=${MENU}")
[ "${SNAP}" = "1" ] && args+=(--env "CPM_DESKTOP_SNAPSHOT_DIR=$(dirname "${HOME_DIR}")/snap")
[ -n "${APPEARANCE}" ] && args+=(--env "FAKE_APPEARANCE=${APPEARANCE}")
[ -n "${SCHEME}" ] && args+=(--env "FAKE_SCHEME=${SCHEME}")
[ -n "${TOGGLE_KIND}" ] && args+=(--env "FAKE_TOGGLE_KIND=${TOGGLE_KIND}")
[ "${PAGE_RELOAD}" = "1" ] && args+=(--env "FAKE_PAGE_RELOAD=1")
[ "${NO_NATIVE_GLASS}" = "1" ] && args+=(--env "CPM_DESKTOP_SELFTEST_NATIVE_GLASS=0")
if [ -n "${TOGGLES}" ]; then
  args+=(--env "FAKE_APPEARANCE_TOGGLES=${TOGGLES%%:*}")
  [ "${TOGGLES#*:}" != "${TOGGLES}" ] && args+=(--env "FAKE_APPEARANCE_INTERVAL_MS=${TOGGLES#*:}")
fi
[ "${APPEARANCE_SELFTEST}" = "1" ] && args+=(--env "CPM_DESKTOP_SELFTEST_APPEARANCE=1")
[ "${IPC_PROBE}" = "1" ] && args+=(--env "CPM_DESKTOP_SELFTEST_IPC=1")
[ "${RESIZE}" = "1" ] && args+=(--env "CPM_DESKTOP_SELFTEST_RESIZE=1")
[ "${FIRST_CLICK}" = "1" ] && args+=(--env "CPM_DESKTOP_SELFTEST_FIRST_CLICK=1")
[ -n "${REDUCE_T}" ] && args+=(--env "CPM_DESKTOP_REDUCE_TRANSPARENCY=${REDUCE_T}")
[ -n "${RT_FLIP}" ] && args+=(--env "CPM_DESKTOP_SELFTEST_RT_FLIP_MS=${RT_FLIP}")
[ -n "${RELOAD}" ] && args+=(--env "CPM_DESKTOP_SELFTEST_RELOAD_MS=${RELOAD}")
[ -n "${MATERIAL}" ] && args+=(--env "CPM_DESKTOP_SELFTEST_MATERIAL=${MATERIAL}")
[ -n "${READY_DELAY}" ] && args+=(--env "FAKE_READY_DELAY_MS=${READY_DELAY}")
if [ -n "${PRE_STATE}" ]; then
  if [ "${PRE_STATE%:dark}" != "${PRE_STATE}" ]; then
    printf '{"theme":"%s","appearance":"dark"}\n' "${PRE_STATE%:dark}" >"${HOME_DIR}/shell-state.json"
  else
    printf '{"theme":"%s"}\n' "${PRE_STATE}" >"${HOME_DIR}/shell-state.json"
  fi
  dim "  预置 ${HOME_DIR}/shell-state.json = ${PRE_STATE}"
fi
[ "${WAIT}" = "1" ] && args+=(-W)

if [ "${INCOMPLETE}" = "1" ]; then
  info "启动 ${APP_NAME}（debug，不给 node / 入口：模拟误开构建中间产物）"
else
  info "启动 ${APP_NAME}（debug）+ 假 sidecar：FAKE_MODE=${MODE}"
fi
dim "  日志：${LOG}"
open "${args[@]}" "${APP}"
ok "已启动。看日志：tail -f \"${LOG}\"；看残留：pgrep -fl fake-sidecar"
