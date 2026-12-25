#!/usr/bin/env bash
# ============================================================
# test-shell.sh —— 桌面壳行为回归（debug 版 .app + 假 sidecar，30 个场景全自动，约 7 分钟；--with-hang 再加 1 个约 3.5 分钟——就绪等待放宽到 180 秒后挂起场景要等满超时）
#
# ⚠️ 会在屏幕上开窗口：每个场景都用 open 拉起 debug 版 .app（真窗口 + 程序坞图标，场景结束自动关）。
#    跑的时候别在同一台机器上做别的事；不能在「不许上屏」的自动化会话里跑。
#
#   bash desktop/dev/test-shell.sh [--no-rebuild] [--keep-app] [--with-hang] [场景名…]
#
# 每个场景用独立的 CPM_HARNESS_HOME（/tmp/cpm-desktop-fake/<场景>/home），跑完按 desktop.log
# 与进程表断言。截图（WebKit 渲染）在 /tmp/cpm-desktop-fake/<场景>/snap/。
# 外观（液态玻璃）场景（glass-* / standard-* / native-glass-* / dark-* / appearance-* / remote-ipc）的断言来自 debug 壳的外观自测：
# 每次外观重算后检查原生视图层级与窗口状态（含窗口外观 Aqua / DarkAqua、原生玻璃开关）、页面里的 window.__CPM_SHELL_APPEARANCE__、
# 页面样式表是不是按当前原生玻璃开关解析的（假页面的 #native-probe），见 src/selftest.rs 末尾。
# native-glass-* 场景要求 macOS 26+（本机有原生玻璃开关）；更早的系统上它们会失败，属预期。
# 不需要辅助功能 / 屏幕录制授权：按键、点击、截图都由 debug 版壳里的自测钩子（src/selftest.rs）完成；
# 壳的 open（浏览器 / Finder / 下载页）一律只记日志不真打开（--no-open）。
#
# debug .app 放在 target/debug/app.noindex/（Spotlight 不收录），跑完默认删掉并从 LaunchServices 注销
# ——它和 target/ 下的 release 壳一样是缺 cpm-node 的中间产物，留着会被当成正式 App 打开。--keep-app 保留（仍注销）。
# ============================================================
set -euo pipefail
# shellcheck source=../scripts/lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/scripts/lib.sh"

REBUILD=1; WITH_HANG=0; KEEP_APP=0; ONLY=()
for a in "$@"; do
  case "${a}" in
    --no-rebuild) REBUILD=0 ;;
    --keep-app) KEEP_APP=1 ;;
    --with-hang) WITH_HANG=1 ;;
    -*) die "未知参数：${a}" ;;
    *) ONLY+=("${a}") ;;
  esac
done

ROOT=/tmp/cpm-desktop-fake
APP="${FAKE_APP_DIR}/${APP_NAME}"
# pgrep -f 用的正则：只认这份 debug 壳
SHELL_RE="app\.noindex/${PRODUCT_NAME}\.app/Contents/MacOS/${MAIN_BINARY}"
PASS=0; FAIL=0; RESULTS=()

cleanup() {
  pkill -f "${SHELL_RE}" 2>/dev/null || true
  ls_unregister "${APP}" "${FAKE_APP_BUILT}"
  if [ "${KEEP_APP}" = "0" ]; then
    rm -rf "${APP}" "${FAKE_APP_BUILT}"
  fi
}
trap cleanup EXIT

residue() { # 打印残留的假 sidecar / 孙进程
  pgrep -fl 'fake-sidecar\.mjs' || true
  pgrep -fl '^/bin/sleep 1000$' || true
}

# scenario <名字> <超时秒> <run-fake 参数…> -- <断言…>
#   断言是 desktop.log 里必须出现的固定串；前缀 ~ = 软断言（缺了只提醒），前缀 ! = 必须不出现，
#   #N:<串> = 至少出现 N 行，@N:<串> = 至多出现 N 行（且至少 1 行）
scenario() {
  local name="$1" timeout="$2"; shift 2
  local args=() expects=()
  while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do args+=("$1"); shift; done
  [ "$#" -gt 0 ] && shift
  expects=("$@")
  if [ "${#ONLY[@]}" -gt 0 ] && [[ " ${ONLY[*]} " != *" ${name} "* ]]; then return 0; fi

  local dir="${ROOT}/${name}" log
  rm -rf "${dir}"; mkdir -p "${dir}/home"
  log="${dir}/home/logs/desktop.log"
  printf '\n%s── %s%s（%s）\n' "${C_BOLD}" "${name}" "${C_RESET}" "${args[*]}"
  local before; before="$(residue)"
  [ -z "${before}" ] || { warn "开跑前就有残留进程：${before}"; }

  FAKE_HOME="${dir}/home" bash "${DESKTOP_DIR}/dev/run-fake.sh" "${args[@]}" --snap --wait --no-open >/dev/null 2>&1 &
  local opener=$! t=0
  while kill -0 "${opener}" 2>/dev/null; do
    sleep 1; t=$((t + 1))
    if [ "${t}" -ge "${timeout}" ]; then
      warn "超时 ${timeout}s 仍未退出，强制结束"
      pkill -f "${SHELL_RE}" 2>/dev/null || true
      break
    fi
  done
  wait "${opener}" 2>/dev/null || true
  sleep 1

  local ok=1 e
  for e in ${expects[@]+"${expects[@]}"}; do
    case "${e}" in
      '~'*) # 软断言：缺了只提醒（依赖 App 能否抢到前台，有人正在用电脑时抢不到）
        e="${e#\~}"
        if grep -qF -- "${e}" "${log}" 2>/dev/null; then dim "  ✓ 日志含：${e}"
        else printf '  %s! 日志缺（软断言，多半是 App 没抢到前台）：%s%s\n' "${C_YELLOW}" "${e}" "${C_RESET}"; fi ;;
      '#'*) # 计数断言：#N:串 = 至少 N 行含这个串
        local want="${e#\#}" n text got
        n="${want%%:*}"; text="${want#*:}"
        got="$(grep -cF -- "${text}" "${log}" 2>/dev/null || true)"
        if [ "${got:-0}" -ge "${n}" ]; then
          dim "  ✓ 日志含 ${got:-0} 行（≥${n}）：${text}"
        else
          printf '  %s✗ 日志只有 %s 行（要 ≥%s）：%s%s\n' "${C_RED}" "${got:-0}" "${n}" "${text}" "${C_RESET}"; ok=0
        fi ;;
      '@'*) # 上限断言：@N:串 = 1 ≤ 行数 ≤ N（测「不循环」：比如页面加载次数有上限）
        local cap="${e#@}" m ctext cgot
        m="${cap%%:*}"; ctext="${cap#*:}"
        cgot="$(grep -cF -- "${ctext}" "${log}" 2>/dev/null || true)"
        if [ "${cgot:-0}" -ge 1 ] && [ "${cgot:-0}" -le "${m}" ]; then
          dim "  ✓ 日志含 ${cgot} 行（1..${m}）：${ctext}"
        else
          printf '  %s✗ 日志有 %s 行（要 1..%s）：%s%s\n' "${C_RED}" "${cgot:-0}" "${m}" "${ctext}" "${C_RESET}"; ok=0
        fi ;;
      '!'*) # 反向断言：必须不出现
        e="${e#!}"
        if grep -qF -- "${e}" "${log}" 2>/dev/null; then
          printf '  %s✗ 日志不该有：%s%s\n' "${C_RED}" "${e}" "${C_RESET}"; ok=0
        else
          dim "  ✓ 日志没有：${e}"
        fi ;;
      *)
        if grep -qF -- "${e}" "${log}" 2>/dev/null; then
          dim "  ✓ 日志含：${e}"
        else
          printf '  %s✗ 日志缺：%s%s\n' "${C_RED}" "${e}" "${C_RESET}"; ok=0
        fi ;;
    esac
  done
  if pgrep -f "${SHELL_RE}" >/dev/null; then
    printf '  %s✗ 壳还活着%s\n' "${C_RED}" "${C_RESET}"; ok=0
    pkill -f "${SHELL_RE}" 2>/dev/null || true
  fi
  local left; left="$(residue)"
  if [ -n "${left}" ]; then
    printf '  %s✗ 残留进程：%s%s\n' "${C_RED}" "${left}" "${C_RESET}"; ok=0
    pkill -f 'fake-sidecar\.mjs' 2>/dev/null || true; pkill -f '^/bin/sleep 1000$' 2>/dev/null || true
  else
    dim "  ✓ 无残留进程（壳 / fake-sidecar / 孙进程）"
  fi
  local snaps; snaps="$(ls "${dir}/snap" 2>/dev/null | tr '\n' ' ')"
  dim "  截图：${snaps:-（无）}"
  if [ "${ok}" = "1" ]; then PASS=$((PASS + 1)); RESULTS+=("✓ ${name}"); else FAIL=$((FAIL + 1)); RESULTS+=("✗ ${name}（日志 ${log}）"); fi
}

if [ "${REBUILD}" = "1" ] || [ ! -d "${APP}" ]; then
  info "打 debug 版 .app"
  bash "${DESKTOP_DIR}/dev/run-fake.sh" --build-only >/dev/null 2>&1 || die "tauri build --debug 失败（手动跑 bash desktop/dev/run-fake.sh --build-only 看输出）"
  ok "${APP}"
fi

scenario ok-edit-close 40 ok --selftest --quit=close -- \
  "[cpm-harness:ready] http://127.0.0.1:" "本机服务就绪" "⌘A 认领=true ⌘C 认领=true ⌘V 认领=true" "~复制=ok" "~粘贴=ok" "[selftest] 触发退出：close" \
  "壳退出（退出请求），收尾本机服务" "stdin EOF → 退出" "已退出（退出码 0"
scenario ok-cmd-q 30 ok --quit=cmd-q -- "本机服务就绪" "触发退出：cmd-q" "壳退出" "stdin EOF → 退出"
scenario ok-cmd-w 30 ok --quit=cmd-w -- "本机服务就绪" "⌘W 认领=true" "壳退出" "stdin EOF → 退出"
scenario fatal 30 fatal --quit=close -- \
  "[cpm-harness:fatal] 端口 46100 被占用" "本机服务已退出（退出码 3）" \
  '"kind":"start"' '"retry":"enabled"' '"download":"hidden"' '"hint":""' "错误态下关闭窗口" "壳退出"
scenario fatal-once-retry 40 fatal-once --retry --quit=close -- \
  "端口 46100 被占用" "点击启动页上的「重试/重启」按钮" "启动页上点了重试/重启" "拉起本机服务（第 2 次）" "本机服务就绪" "触发退出：close"
# 连续失败：前两次随点随试，第 3 次起按钮禁用倒计时 + 提示看日志；绕过按钮直接 invoke 也被壳拒绝
scenario fatal-backoff 60 fatal --retry=5 --quit=close -- \
  "拉起本机服务（第 3 次）" "!拉起本机服务（第 4 次）" "已连续失败 3 次" '"retry":"disabled"' '"primary":["open-logs"]' \
  "「重试/重启」按钮不可用" "已连续失败 3 次，退避中" "错误态下关闭窗口" "壳退出"
# 误开构建中间产物：debug .app 本身没有 cpm-node / Resources/app → 「安装包不完整」，只有「打开下载页」「打开日志」
scenario incomplete 30 --incomplete --retry --click=open-download --quit=close -- \
  "安装包不完整：缺少" "Contents/MacOS/cpm-node" '"kind":"incomplete"' '"title":"CPM-o Desktop 安装不完整"' \
  '"retry":"hidden"' '"download":"enabled"' '"logs":"enabled"' '"primary":["open-download"]' \
  "点击启动页上的 #open-download" "打开下载页 ${FAKE_HOMEPAGE_URL}" \
  "（自测，不真打开）open ${FAKE_HOMEPAGE_URL}" "安装包不完整，忽略重试" \
  "!拉起本机服务（第 2 次）" "!本机服务 pid=" "错误态下关闭窗口" "壳退出"
scenario exit-before-ready 30 exit --quit=close -- \
  "Cannot find module" "本机服务已退出（退出码 2）" "错误态下关闭窗口"
scenario crash-after-ready 50 crash-after:3 --retry --quit=close --quit-on-fail -- \
  "本机服务就绪" "crash-after:3：退出码 1" "本机服务已退出（退出码 1）" '"kind":"crash"' '"retryText":"重启"' \
  "点击启动页上的「重试/重启」按钮" "拉起本机服务（第 2 次）" "错误态下关闭窗口" "壳退出"
scenario exit0-after-ready 30 exit0-after:3 -- \
  "本机服务就绪" "exit0-after:3：退出码 0" "本机服务在就绪后正常退出，壳随之退出"
scenario menu-deeplink 30 ok --menu=about --quit=close -- \
  "本机服务就绪" "触发菜单：about" "settings?group=about" "壳退出"
scenario stubborn-kill 40 stubborn --grandchild --quit=close -- \
  "grandchild sleep pid=" "本机服务就绪" "stdin EOF（stubborn：假装没看见）" "5 秒内没有退出，强制结束整个进程组"
# ── 外观（液态玻璃，契约 v1）──────────────────────────────────────
# 断言串里的「（原生）：material=」只出现在原生层断言通过的行，「（页面）：{」只出现在页面状态断言通过的行。
# 50 次 glass↔standard 来回切换：每次重算都断言 NSGlassEffectView（tag 96945937）有且只有一个、在 WKWebView 之下、铺满，
# isOpaque / drawsBackground / overlay 标题栏与期望一致，撤销后与原貌逐项一致，文档开始脚本恰好一条；页面里的状态与事件 detail 一致。
# 之后重新加载页面验证状态重放；就绪 12 秒后假 sidecar 以 0 退出、壳随之退出（= 全程没崩）
scenario glass-toggle-50 60 exit0-after:12 --appearance=glass --toggles=50:120 --appearance-selftest --reload=9000 --no-native-glass -- \
  "外观能力 appearance-v1,material=liquid-glass,titlebar=overlay" \
  "CPM_DESKTOP_SHELL_FEATURES=appearance-v1,material=liquid-glass,titlebar=overlay" \
  "本机服务报告外观 glass" "外观 → glass：已上 liquid-glass，标题栏 overlay" "外观 → standard：无材质，窗口是标准样式" \
  "外观来回切换 50 次完成" "#51:（原生）：material=" "#51:（页面）：{" "!外观断言失败" \
  "重新加载页面" "外观断言 ok （页面加载后 http）" "本机服务在就绪后正常退出，壳随之退出"
# 切换的同时连续改窗口尺寸（材质视图跟着铺满、不崩）
scenario glass-toggle-resize 60 exit0-after:9 --appearance=glass --toggles=40:100 --appearance-selftest --resize --no-native-glass -- \
  "连续改窗口尺寸 40 次完成" "外观来回切换 40 次完成" "#41:（原生）：material=" "!外观断言失败" \
  "本机服务在就绪后正常退出，壳随之退出"
# 系统「减少透明度」开着：glass 也不上材质（material=none、reduceTransparency=true）；
# 运行中关掉（覆盖值 + 系统通知，与系统设置变化同一条路径）→ 立刻上 liquid-glass
scenario glass-reduce-transparency 40 exit0-after:7 --appearance=glass --reduce-transparency=1 --rt-flip=2500 --appearance-selftest -- \
  "系统开着「减少透明度」，不上材质" '"material":"none","titlebarInset":0,"reduceTransparency":true' \
  "模拟系统「减少透明度」→ false" "（系统「减少透明度」设置变化）" "外观 → glass：已上 liquid-glass" \
  '"material":"liquid-glass"' 'report boot-native: {"supports":false,"parsed":false}' \
  "原生玻璃开关已打开，重新加载界面" 'report boot-native: {"supports":true,"parsed":true}' \
  "!外观断言失败" "本机服务在就绪后正常退出，壳随之退出"
# 启动即生效：上次是 glass → 创建窗口后、sidecar 就绪前就上材质；启动页与界面在文档开始时就拿到状态（首帧即玻璃，不闪标准界面）
scenario glass-startup-persisted 40 exit0-after:4 --pre-state=glass --appearance=glass --ready-delay=2500 --appearance-selftest -- \
  "上次保存的外观 glass" "外观：按上次保存的 glass 先上材质" "外观 → glass：已上 liquid-glass" \
  '启动页外观：{"boot":"liquid-glass","glass":true' 'report boot-appearance: {"theme":"glass","material":"liquid-glass"' \
  'report boot-native: {"supports":true,"parsed":true}' "!重新加载界面（已解析的样式表" \
  "!外观断言失败" "本机服务在就绪后正常退出，壳随之退出"
# 上次是 glass、这次 sidecar 说 standard：就绪前撤掉，界面文档开始时拿到的就是 standard，并记住 standard
scenario glass-persisted-then-standard 40 exit0-after:4 --pre-state=glass --appearance=standard --appearance-selftest -- \
  "外观：按上次保存的 glass 先上材质" "本机服务报告外观 standard" "外观：已记住 standard" "外观 → standard：无材质" \
  'report boot-appearance: {"theme":"standard","material":"none","titlebarInset":0,"reduceTransparency":false,"appearance":"light","nativeGlass":false}' \
  "原生玻璃开关已关闭（当前页面 tauri" 'report boot-native: {"supports":false,"parsed":false}' \
  "!外观断言失败" "本机服务在就绪后正常退出，壳随之退出"
# 默认 standard：什么材质都不加，窗口与原来一致；原生玻璃开关从没开过
scenario standard-default 30 exit0-after:3 --appearance-selftest -- \
  "上次保存的外观 standard" "本机服务报告外观 standard" "（原生）：material=none" "!已上 liquid-glass" "!外观断言失败" \
  'report boot-appearance: {"theme":"standard","material":"none","titlebarInset":0,"reduceTransparency":false,"appearance":"light","nativeGlass":false}' \
  'report boot-native: {"supports":false,"parsed":false}' "窗口外观=跟随系统" "!原生玻璃开关已打开" \
  "本机服务在就绪后正常退出，壳随之退出"
# 不懂外观契约的旧 sidecar（不打外观行）：壳保持标准界面，照常就绪
scenario appearance-old-sidecar 30 exit0-after:3 --appearance=none --appearance-selftest -- \
  "!本机服务报告外观" "本机服务就绪" "（原生）：material=none" "!原生玻璃开关已打开" "!外观断言失败" \
  "本机服务在就绪后正常退出，壳随之退出"
# macOS 13–25 的回退分支（在本机强制走 vibrancy）：NSVisualEffectView（tag 91376254）在 WKWebView 之下
scenario glass-vibrancy-fallback 40 exit0-after:5 --material=vibrancy --appearance=glass --toggles=10:150 --appearance-selftest -- \
  "外观能力 appearance-v1,material=vibrancy,titlebar=overlay（AppKit" "外观 → glass：已上 vibrancy" "#11:（原生）：material=" \
  "原生玻璃不可用" "!原生玻璃开关已打开" \
  "!外观断言失败" "本机服务在就绪后正常退出，壳随之退出"
# 本机没有原生材质：glass 请求照收，material=none，窗口不动
scenario glass-no-material 30 exit0-after:3 --material=none --appearance=glass --appearance-selftest -- \
  "外观能力 appearance-v1（AppKit" "没上材质（本机不支持或上材质失败）" "（原生）：material=none" "!外观断言失败" \
  "本机服务在就绪后正常退出，壳随之退出"
# 首击：主窗口不是 key window（刚点过桌宠 / 用过别的 App）时点一下界面里的按钮，这一下要直接生效——
# 不能只把窗口激活、要再点一次（主窗口 acceptFirstMouse）。再击是对照：证明合成点击本身送得到页面
scenario first-click 40 exit0-after:8 --first-click -- \
  "本机服务就绪" "WKWebView acceptsFirstMouse=Some(true)" "首击（主窗口非 key）：mousedown=1 click=1" \
  "再击（主窗口是 key）：mousedown=2 click=2" "首击结论：一下就生效" "!首击自测跳过" \
  "本机服务在就绪后正常退出，壳随之退出"
# sidecar 页面（http://127.0.0.1:<随机端口>，对 Tauri 是远端页面）上 IPC / ACL / drag.js 能不能用：
# remote capability（端口通配）放行拖窗与双击缩放，别的窗口命令与壳命令一律拒绝
scenario remote-ipc 40 exit0-after:6 --appearance=glass --ipc-probe -- \
  "远端 IPC：internals=true start_dragging=放行 internal_toggle_maximize=放行 window.title=拒绝 desktop_retry=拒绝 drag.js=生效" \
  "!drag.js 的双击真的缩放了窗口" "本机服务在就绪后正常退出，壳随之退出"
# ── 外观契约 v2：原生玻璃开关（macOS 26+）与窗口明暗 ────────────────────
# 第一次运行（没有 shell-state.json）：外观行 glass 先于 ready 到达 → 在启动页上就打开原生玻璃开关（不重新加载启动页），
# 界面第一次加载时样式表就按开关解析（假页面的 #native-probe 留住了 -apple-visual-effect）
scenario native-glass-first-run 30 exit0-after:4 --appearance=glass --appearance-selftest -- \
  "外观能力 appearance-v1,material=liquid-glass,titlebar=overlay,native-glass" \
  "CPM_DESKTOP_SHELL_FEATURES=appearance-v1,material=liquid-glass,titlebar=overlay,native-glass" \
  "原生玻璃开关已打开（当前页面 tauri" 'report boot-native: {"supports":true,"parsed":true}' \
  '"nativeGlass":true' "样式表按原生玻璃开关（开）解析" "!重新加载界面（已解析的样式表" "!外观断言失败" \
  "本机服务在就绪后正常退出，壳随之退出"
# 运行中切档：每切一次原生玻璃开关，界面重新加载一次（导航到当前地址）；假页面同时像真前端一样自己整页重载——
# 两者叠加最多多载一次、不循环：6 次切换，界面加载次数 ≤ 1 + 6×2
scenario native-glass-toggle 50 exit0-after:14 --appearance=glass --toggles=6:1500 --page-reload --appearance-selftest -- \
  "外观来回切换 6 次完成" "#6:重新加载界面（已解析的样式表" "原生玻璃开关已关闭，重新加载界面" "原生玻璃开关已打开，重新加载界面" \
  "report page-reload:" "@13:report page: loaded" "样式表按原生玻璃开关（开）解析" "样式表按原生玻璃开关（关）解析" \
  "#7:（原生）：material=" "!外观断言失败" "本机服务在就绪后正常退出，壳随之退出"
# 压力：30 次快速来回切换（每次都切原生玻璃开关、重新加载界面）不崩；每次重算的原生层断言都过；中途被取代的页面检查让位，
# 最后一次切换之后的页面检查必须通过
scenario native-glass-storm 50 exit0-after:12 --appearance=glass --toggles=30:150 --appearance-selftest -- \
  "外观来回切换 30 次完成" "#31:（原生）：material=" "#30:重新加载界面（已解析的样式表" "外观断言 ok" "!外观断言失败" \
  "本机服务在就绪后正常退出，壳随之退出"
# 本机没有原生玻璃开关（调试覆盖）：能力里没有 native-glass，玻璃档照上窗口材质，页面用 CSS 画的玻璃，从不重新加载
scenario native-glass-unavailable 30 exit0-after:4 --appearance=glass --no-native-glass --toggles=2:800 --appearance-selftest -- \
  "外观能力 appearance-v1,material=liquid-glass,titlebar=overlay（AppKit" "外观 → glass：已上 liquid-glass" "原生玻璃不可用" \
  'report boot-native: {"supports":false,"parsed":false}' "!原生玻璃开关已打开" "!重新加载界面" "!外观断言失败" \
  "本机服务在就绪后正常退出，壳随之退出"
# 暗色配色：上次是 glass + 暗色（v2 的 shell-state.json）→ 启动页文档开始时就是深色玻璃样式、窗口 DarkAqua；
# 运行中只换明暗（4 次）：只改窗口外观（Aqua ↔ DarkAqua），材质视图不动、原生玻璃开关不动、界面不重新加载
scenario dark-scheme 40 exit0-after:6 --pre-state=glass:dark --appearance=glass --scheme=dark --toggles=4:800 --toggle-kind=scheme --appearance-selftest -- \
  "上次保存的外观 glass（深色配色）" "本机服务报告外观 glass（深色配色）" '启动页外观：{"boot":"liquid-glass","glass":true' '"dark":true}' \
  "窗口深色（DarkAqua）" "窗口浅色（Aqua）" "窗口外观=NSAppearanceNameDarkAqua" "窗口外观=NSAppearanceNameAqua" \
  '"appearance":"dark","nativeGlass":true' "#5:（原生）：material=liquid-glass" "!重新加载界面（已解析的样式表" "!外观断言失败" \
  "本机服务在就绪后正常退出，壳随之退出"
# 标准档 + 暗色配色：窗口原貌不动（外观仍跟随系统），原生玻璃开关不开；页面状态带 appearance=dark
scenario standard-dark 30 exit0-after:3 --appearance=standard --scheme=dark --appearance-selftest -- \
  "本机服务报告外观 standard（深色配色）" "（原生）：material=none" "窗口外观=跟随系统" '"appearance":"dark","nativeGlass":false' \
  'report boot-native: {"supports":false,"parsed":false}' "!原生玻璃开关已打开" "!外观断言失败" "本机服务在就绪后正常退出，壳随之退出"
# v1 的老 sidecar（外观行不带 appearance 字段）：按浅色处理，玻璃档窗口 Aqua
scenario appearance-v1-line 30 exit0-after:3 --appearance=glass --scheme=none --appearance-selftest -- \
  "本机服务报告外观 glass（浅色配色）" "窗口浅色（Aqua）" '"appearance":"light"' "!外观断言失败" \
  "本机服务在就绪后正常退出，壳随之退出"
if [ "${WITH_HANG}" = "1" ]; then
  scenario hang-timeout 240 hang --quit=close -- "hang：永不握手" "等待就绪握手超时" "错误态下关闭窗口" "壳退出"
fi

printf '\n%s结果%s：%s 通过，%s 失败\n' "${C_BOLD}" "${C_RESET}" "${PASS}" "${FAIL}"
for r in ${RESULTS[@]+"${RESULTS[@]}"}; do echo "  ${r}"; done

# 收尾：删掉 / 注销 debug 壳（trap 里做），再清 LaunchServices 的过期登记、查 Spotlight
cleanup
ls_purge_stale
ls_report_residue
[ "${FAIL}" -eq 0 ]
