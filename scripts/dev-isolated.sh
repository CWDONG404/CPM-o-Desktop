#!/bin/bash
# 隔离开发栈：独立 admin-server（临时库 / 临时数据目录 / 不存在的配置文件路径）+ admin-web 的 Vite dev，一键拉起。
#
#   bash scripts/dev-isolated.sh            前台运行；Ctrl-C / 被托管方结束时一并收掉后端
#   打开 http://127.0.0.1:46350/
#
# 用途：界面验证、截图、演示——**绝不碰** ~/.cpm-harness 与仓库 data/harness.db（用户生产态配置库）。
# 每次启动都是「全新安装」状态（除非复用同一 CPMH_ISOLATED_TMP 目录），所以首启会进安装引导；
# 要跳过引导：打开 http://127.0.0.1:46350/?onboarding=skip 一次即可（写 localStorage 键 cpm-onboarding.done）。
#
# 可调：CPMH_ISOLATED_PORT（46350）、CPMH_ISOLATED_API_PORT（46351）、CPMH_ISOLATED_TMP（/tmp/cpmh-isolated）、
#       CPMH_ISOLATED_RESET=1（启动前清空临时目录，回到全新安装态）。
# 依赖 packages/core 已 build（admin-server 经 @cpmo/core 的 dist 装载插件）：pnpm --filter @cpmo/core build。
set -u

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin${PATH:+:$PATH}"

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
TMP="${CPMH_ISOLATED_TMP:-/tmp/cpmh-isolated}"
WEB_PORT="${CPMH_ISOLATED_PORT:-46350}"
API_PORT="${CPMH_ISOLATED_API_PORT:-46351}"
API_LOG="${TMP}/logs/api.log"

NODE="$(command -v node || true)"
TSX_CLI="${REPO}/packages/admin-server/node_modules/tsx/dist/cli.mjs"
VITE_CLI="${REPO}/apps/admin-web/node_modules/vite/bin/vite.js"

say() { printf '[dev-isolated] %s\n' "$*"; }
die() { say "错误：$*" >&2; exit 1; }

[ -n "${NODE}" ] && [ -x "${NODE}" ] || die "找不到 node"
[ -f "${TSX_CLI}" ] || die "找不到 tsx：${TSX_CLI}（依赖没装？pnpm install）"
[ -f "${VITE_CLI}" ] || die "找不到 vite：${VITE_CLI}（依赖没装？pnpm install）"
[ -f "${REPO}/packages/core/dist/index.js" ] || die "packages/core 未构建：先跑 pnpm --filter @cpmo/core build"

listener_pid() { lsof -tiTCP:"$1" -sTCP:LISTEN -n -P 2>/dev/null | head -n 1; }

# ─── 端口检查 ──────────────────────────────────────────────────────────────
pid="$(listener_pid "${WEB_PORT}")"
[ -z "${pid}" ] || die "端口 ${WEB_PORT} 已被占用（PID ${pid}）——隔离栈可能已在跑，直接打开 http://127.0.0.1:${WEB_PORT}/"
pid="$(listener_pid "${API_PORT}")"
if [ -n "${pid}" ]; then
  # 前端端口空着、后端还在：只可能是上一轮留下的孤儿；确认是本栈的库（dataDir 指向 TMP）才收掉
  if curl -s --max-time 2 "http://127.0.0.1:${API_PORT}/api/v1/app/info" | grep -q "\"dataDir\":\"${TMP}/data\""; then
    say "收掉上一轮遗留的后端（PID ${pid}）"
    kill "${pid}" 2>/dev/null
    for _ in 1 2 3 4 5 6 7 8 9 10; do [ -z "$(listener_pid "${API_PORT}")" ] && break; sleep 0.5; done
    [ -z "$(listener_pid "${API_PORT}")" ] || kill -9 "${pid}" 2>/dev/null
    sleep 0.3
  else
    die "端口 ${API_PORT} 被别的进程占用（PID ${pid}），不是本栈的后端，不动它；换 CPMH_ISOLATED_API_PORT 再试"
  fi
fi

# 端口都确认空出来之后才清目录：栈还在跑时 RESET 会把它正开着的库删掉（进程照写已删除的文件，重启即丢）
if [ "${CPMH_ISOLATED_RESET:-0}" = "1" ] && [ -d "${TMP}" ]; then
  say "清空临时目录 ${TMP}（回到全新安装态）"
  rm -rf "${TMP}"
fi
mkdir -p "${TMP}/data" "${TMP}/home" "${TMP}/logs" || die "建不了 ${TMP}"

# ─── 后端（独立临时库；首次运行自动建库） ────────────────────────────────────
: >"${API_LOG}"
(
  cd "${REPO}/packages/admin-server" || exit 1
  exec env \
    CPM_DB_FILE="${TMP}/harness.db" \
    CPM_DATA_DIR="${TMP}/data" \
    CPM_CONFIG_FILE="${TMP}/config.json" \
    CPMO_HOME="${TMP}/home" \
    CPM_HARNESS_HOME="${TMP}/home" \
    ADMIN_PORT="${API_PORT}" \
    CPM_BIND_HOST=127.0.0.1 \
    "${NODE}" "${TSX_CLI}" src/index.ts
) >>"${API_LOG}" 2>&1 </dev/null &
API_PID=$!

cleanup() {
  say "收掉后端（PID ${API_PID}）"
  kill "${API_PID}" 2>/dev/null
}
trap cleanup EXIT INT TERM

say "等待后端就绪 http://127.0.0.1:${API_PORT} …（日志 ${API_LOG}）"
for _ in $(seq 1 120); do
  if curl -s --max-time 1 "http://127.0.0.1:${API_PORT}/api/v1/app/info" >/dev/null 2>&1; then break; fi
  kill -0 "${API_PID}" 2>/dev/null || die "后端提前退出，见 ${API_LOG}"
  sleep 0.5
done
curl -s --max-time 1 "http://127.0.0.1:${API_PORT}/api/v1/app/info" >/dev/null 2>&1 || die "后端 60 秒内未就绪，见 ${API_LOG}"
say "后端就绪；库 ${TMP}/harness.db"

# ─── 前端（Vite dev，代理到隔离后端；exec 接管 PID 让托管方盯它） ─────────────
cd "${REPO}/apps/admin-web" || die "进不了 apps/admin-web"
say "前端 http://127.0.0.1:${WEB_PORT}/ （首启会进安装引导；?onboarding=skip 可跳过）"
exec env PORT="${WEB_PORT}" ADMIN_SERVER_URL="http://127.0.0.1:${API_PORT}" "${NODE}" "${VITE_CLI}" --host 127.0.0.1 --strictPort
