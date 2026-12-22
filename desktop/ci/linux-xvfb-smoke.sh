#!/usr/bin/env bash
# ============================================================
# linux-xvfb-smoke.sh —— 在 Xvfb 里用假 sidecar 跑一遍 Linux 壳（无需 payload、无需桌面环境）
#
#   bash desktop/ci/linux-xvfb-smoke.sh <cpm-harness 可执行文件> <输出目录> [场景…]
#
#   在构建镜像 cpmod-desktop-build（desktop/ci/linux-build.Dockerfile）里跑，仓库根挂在任意位置均可：
#     docker run --rm -v "$PWD":/src -w /src cpmod-desktop-build:<标签> \
#       bash desktop/ci/linux-xvfb-smoke.sh <cpm-harness> desktop/out/verify/linux
#
# 场景（缺省全跑）：
#   ready          启动页（截图 splash.png）→ 就绪导航到假 sidecar 页面（截图 ready.png）→ sidecar 正常退出、壳随之退出
#   pet-nocomp     sidecar 报 pet 行、X 没有合成器：不建桌宠、日志说明原因、主窗口照常
#   pet-comp       起 xcompmgr 合成器后同上：建透明桌宠窗口（截图 pet.png）
#   stubborn-kill  sidecar 无视 stdin EOF + 带孙进程：菜单快捷键 Ctrl+Q 退出 → 5 秒后强杀整个进程组、孙进程也没了
#   incomplete     不给内置 node / 入口：「安装包不完整」错误态（截图 incomplete.png）
#
# 每个场景的壳日志在 <输出目录>/<场景>.log；任一断言失败退出码 1。
# 假 sidecar 是 desktop/dev/fake-sidecar.mjs（只按契约说话，见其文件头）。
# ============================================================
set -euo pipefail

BIN="${1:?用法：linux-xvfb-smoke.sh <cpm-harness> <输出目录> [场景…]}"
OUT="${2:?用法：linux-xvfb-smoke.sh <cpm-harness> <输出目录> [场景…]}"
shift 2
SCENARIOS=("$@")
[ "${#SCENARIOS[@]}" -gt 0 ] || SCENARIOS=(ready pet-nocomp pet-comp stubborn-kill incomplete)

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
FAKE="${REPO}/desktop/dev/fake-sidecar.mjs"
NODE="$(command -v node)"
BIN="$(cd "$(dirname "${BIN}")" && pwd)/$(basename "${BIN}")"
mkdir -p "${OUT}"
OUT="$(cd "${OUT}" && pwd)"
[ -x "${BIN}" ] || { echo "不是可执行文件：${BIN}"; exit 2; }
[ -f "${FAKE}" ] || { echo "找不到假 sidecar：${FAKE}"; exit 2; }

for tool in Xvfb import xwininfo xprop xdotool; do
  command -v "${tool}" > /dev/null || { echo "缺少 ${tool}（构建镜像里应当有：xvfb / imagemagick / x11-utils / xdotool）"; exit 2; }
done

WORK="$(mktemp -d /tmp/cpmod-xvfb.XXXXXX)"
DISPLAY_NUM=":$((90 + RANDOM % 9))"
export DISPLAY="${DISPLAY_NUM}"
export NO_AT_BRIDGE=1           # 没有无障碍总线时 GTK 不去连、不刷警告
export LC_ALL=C.UTF-8           # 容器缺省 POSIX locale：xdotool / xprop 读不了 UTF-8 窗口标题（「桌宠」查不到）
XVFB_PID=""
COMP_PID=""
SHELL_PID=""

cleanup() {
  [ -n "${SHELL_PID}" ] && kill -9 "${SHELL_PID}" 2> /dev/null || true
  [ -n "${COMP_PID}" ] && kill "${COMP_PID}" 2> /dev/null || true
  [ -n "${XVFB_PID}" ] && kill "${XVFB_PID}" 2> /dev/null || true
  rm -rf "${WORK}"
}
trap cleanup EXIT

Xvfb "${DISPLAY}" -screen 0 1600x1000x24 -nolisten tcp > "${WORK}/xvfb.log" 2>&1 &
XVFB_PID=$!
for _ in $(seq 50); do xwininfo -root > /dev/null 2>&1 && break; sleep 0.1; done
xwininfo -root > /dev/null 2>&1 || { echo "Xvfb 没起来"; cat "${WORK}/xvfb.log"; exit 2; }

# 先打一行 pet 行、再进假 sidecar 的包装（假 sidecar 自己不报 pet 行）
cat > "${WORK}/pet-wrapper.mjs" << EOF
console.log('[cpm-harness:pet] {"enabled":true,"pinMode":"always_on_top","startWithMainHidden":false,"allWorkspaces":true}');
await import('file://${FAKE}');
EOF

FAILED=0
pass() { echo "  ✔ $*"; }
fail() { echo "  ✘ $*"; FAILED=1; }

# 起壳：run_shell <场景> <家目录> [环境变量=值 …]
run_shell() {
  local name="$1" home="$2"
  shift 2
  env CPM_HARNESS_HOME="${home}" "$@" "${BIN}" > "${OUT}/${name}.stderr" 2>&1 &
  SHELL_PID=$!
}

# 等日志里出现某一行：wait_log <日志> <文本> <秒>
wait_log() {
  local log="$1" text="$2" secs="$3"
  for _ in $(seq $((secs * 10))); do
    grep -qF -- "${text}" "${log}" 2> /dev/null && return 0
    sleep 0.1
  done
  return 1
}

wait_exit() {
  local secs="$1"
  for _ in $(seq $((secs * 10))); do
    kill -0 "${SHELL_PID}" 2> /dev/null || { wait "${SHELL_PID}" 2> /dev/null || true; SHELL_PID=""; return 0; }
    sleep 0.1
  done
  return 1
}

stop_shell() {
  if [ -n "${SHELL_PID}" ]; then
    kill "${SHELL_PID}" 2> /dev/null || true
    wait_exit 8 || { kill -9 "${SHELL_PID}" 2> /dev/null || true; SHELL_PID=""; }
  fi
}

expect_log() {
  local log="$1" text
  shift
  for text in "$@"; do
    if grep -qF -- "${text}" "${log}"; then pass "日志有「${text}」"; else fail "日志里没有「${text}」"; fi
  done
}

# 找不到时输出空串、不让 set -e 退出（xdotool search 没命中退出码 1）
main_window_id() {
  { xdotool search --onlyvisible --name '^CPM-o Desktop$' 2> /dev/null || true; } | head -1
}

snap() {
  import -window root "${OUT}/$1.png" && pass "截图 ${OUT}/$1.png"
}

scenario_ready() {
  local home="${WORK}/ready" log
  log="${home}/logs/desktop.log"
  run_shell ready "${home}" CPM_DESKTOP_NODE="${NODE}" CPM_DESKTOP_ENTRY="${FAKE}" CPM_DESKTOP_PAYLOAD="${REPO}/desktop/dev" \
    FAKE_MODE=exit0-after:6 FAKE_READY_DELAY_MS=3000
  wait_log "${log}" "本机服务 pid=" 20 && pass "拉起假 sidecar" || fail "没拉起假 sidecar"
  sleep 1.5
  snap splash
  if wait_log "${log}" "本机服务就绪" 30; then pass "就绪握手"; else fail "30 秒内没就绪"; fi
  sleep 2
  local wid
  wid="$(main_window_id)"
  if [ -n "${wid}" ]; then
    pass "主窗口 0x$(printf '%x' "${wid}")：$(xwininfo -id "${wid}" | grep -E 'Width|Height' | tr -s ' ' | tr '\n' ' ')"
    echo "    $(xprop -id "${wid}" WM_CLASS 2> /dev/null || true)"
    # _NET_WM_ICON 的前两个数是第一张图标的宽、高
    local icon
    icon="$(xprop -id "${wid}" -notype 32c _NET_WM_ICON 2> /dev/null | sed -n 's/^_NET_WM_ICON = \([0-9]*\), \([0-9]*\),.*/\1x\2/p' || true)"
    if [ "${icon}" = "256x256" ]; then pass "窗口图标 ${icon}"; else fail "窗口图标不是 256x256（${icon:-没设 _NET_WM_ICON}）"; fi
  else
    fail "找不到标题为 CPM-o Desktop 的窗口"
  fi
  snap ready
  if wait_exit 20; then pass "sidecar 正常退出后壳随之退出"; else fail "壳没退出"; stop_shell; fi
  cp "${log}" "${OUT}/ready.log"
  expect_log "${log}" "拉起本机服务（第 1 次）" "本机服务就绪" "本机服务在就绪后正常退出，壳随之退出"
}

pet_case() {
  local name="$1" home="${WORK}/$1" log
  log="${home}/logs/desktop.log"
  run_shell "${name}" "${home}" CPM_DESKTOP_NODE="${NODE}" CPM_DESKTOP_ENTRY="${WORK}/pet-wrapper.mjs" CPM_DESKTOP_PAYLOAD="${REPO}/desktop/dev" \
    FAKE_MODE=exit0-after:8 FAKE_READY_DELAY_MS=800
  wait_log "${log}" "本机服务就绪" 30 && pass "就绪握手" || fail "30 秒内没就绪"
  sleep 3
}

scenario_pet_nocomp() {
  pet_case pet-nocomp
  local log="${WORK}/pet-nocomp/logs/desktop.log"
  wait_exit 20 || stop_shell
  cp "${log}" "${OUT}/pet-nocomp.log"
  expect_log "${log}" "本机服务报告桌宠" "本机桌面不支持透明窗口" "本机服务在就绪后正常退出，壳随之退出"
}

scenario_pet_comp() {
  if ! command -v xcompmgr > /dev/null; then
    fail "没有 xcompmgr（构建镜像里应当有），跳过透明桌宠"
    return
  fi
  xcompmgr > "${WORK}/xcompmgr.log" 2>&1 &
  COMP_PID=$!
  sleep 0.5
  pet_case pet-comp
  local log="${WORK}/pet-comp/logs/desktop.log"
  local pid
  pid="$({ xdotool search --onlyvisible --name '^CPM-o Desktop 桌宠$' 2> /dev/null || true; } | head -1)"
  if [ -n "${pid}" ]; then
    pass "桌宠窗口 0x$(printf '%x' "${pid}")：$(xwininfo -id "${pid}" | grep -E 'Absolute|Width|Height|Depth' | tr -s ' ' | tr '\n' ' ')"
    # 32 位深度 = 建在 RGBA visual 上（有合成器时窗口才能透明）
    xwininfo -id "${pid}" | grep -q 'Depth: 32' && pass "桌宠窗口是 32 位 RGBA visual" || fail "桌宠窗口不是 32 位 visual（透明不了）"
  else
    fail "找不到桌宠窗口"
  fi
  snap pet
  wait_exit 20 || stop_shell
  kill "${COMP_PID}" 2> /dev/null || true
  COMP_PID=""
  cp "${log}" "${OUT}/pet-comp.log"
  expect_log "${log}" "本机服务报告桌宠" "桌宠：创建窗口" "桌宠：显示"
}

scenario_stubborn_kill() {
  local home="${WORK}/stubborn" log
  log="${home}/logs/desktop.log"
  run_shell stubborn-kill "${home}" CPM_DESKTOP_NODE="${NODE}" CPM_DESKTOP_ENTRY="${FAKE}" CPM_DESKTOP_PAYLOAD="${REPO}/desktop/dev" \
    FAKE_MODE=stubborn FAKE_GRANDCHILD=1 FAKE_READY_DELAY_MS=800
  wait_log "${log}" "本机服务就绪" 30 && pass "就绪握手" || fail "30 秒内没就绪"
  sleep 1
  local gc wid
  gc="$(sed -n 's/.*grandchild sleep pid=\([0-9]*\).*/\1/p' "${log}" | head -1)"
  wid="$(main_window_id)"
  if [ -n "${wid}" ]; then
    xdotool windowfocus --sync "${wid}" 2> /dev/null || xdotool windowfocus "${wid}" || true
    sleep 0.3
    xdotool key --clearmodifiers ctrl+q
  else
    fail "找不到主窗口，没法按 Ctrl+Q"
  fi
  if wait_exit 20; then pass "Ctrl+Q 后壳退出"; else fail "Ctrl+Q 后 20 秒壳还没退出"; stop_shell; fi
  cp "${log}" "${OUT}/stubborn-kill.log"
  expect_log "${log}" "stdin EOF（stubborn：假装没看见）" "5 秒内没有退出，强制结束整个进程组"
  if [ -n "${gc}" ]; then
    sleep 0.3
    if kill -0 "${gc}" 2> /dev/null; then fail "孙进程 ${gc} 还活着"; else pass "孙进程 ${gc} 已随进程组结束"; fi
  else
    fail "日志里没有孙进程 pid"
  fi
}

scenario_incomplete() {
  local home="${WORK}/incomplete" log
  log="${home}/logs/desktop.log"
  run_shell incomplete "${home}" CPM_DESKTOP_SELFTEST_NO_OPEN=1
  wait_log "${log}" "安装包不完整" 20 && pass "识别出安装包不完整" || fail "没报安装包不完整"
  sleep 3
  snap incomplete
  stop_shell
  cp "${log}" "${OUT}/incomplete.log"
  expect_log "${log}" "cpm-node" "resources/app/packages/admin-server/dist/desktop.js"
}

echo "壳：${BIN}"
echo "输出：${OUT}（DISPLAY=${DISPLAY}）"
for s in "${SCENARIOS[@]}"; do
  echo "== ${s} =="
  case "${s}" in
    ready) scenario_ready ;;
    pet-nocomp) scenario_pet_nocomp ;;
    pet-comp) scenario_pet_comp ;;
    stubborn-kill) scenario_stubborn_kill ;;
    incomplete) scenario_incomplete ;;
    *) fail "没有这个场景：${s}" ;;
  esac
done
if [ "${FAILED}" = 0 ]; then echo "全部通过"; else echo "有断言失败"; fi
exit "${FAILED}"
