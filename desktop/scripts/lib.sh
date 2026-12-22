#!/usr/bin/env bash
# ============================================================
# lib.sh —— desktop/scripts/* 的公共函数（只被 source，不单独执行）
#
# 约定：
#   - 变量一律写 ${VAR}：macOS 自带 bash 3.2 下「$VAR中文」会被当成变量名的一部分，
#     在 set -u 下直接报 unbound variable；
#   - 公证凭据只走钥匙串配置（--keychain-profile，配置名见 CPM_NOTARY_PROFILE），任何密码都不进命令行；
#   - DEPOT_TOKEN 只进 curl 的参数，不 echo、不写日志、不进 set -x（命令行参数在本机 ps 里短暂可见，不要在共享机器上跑发布）。
# ============================================================

DESKTOP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "${DESKTOP_DIR}/.." && pwd)"
SRC_TAURI="${DESKTOP_DIR}/src-tauri"
OUT_DIR="${CPM_DESKTOP_OUT:-${DESKTOP_DIR}/out}"
CACHE_DIR="${CPM_DESKTOP_CACHE:-${HOME}/.cache/cpm-harness-desktop}"

PRODUCT_NAME="CPM-o Desktop"
APP_NAME="${PRODUCT_NAME}.app"
MAIN_BINARY="cpm-harness"
NODE_BINARY="cpm-node"
BUNDLE_ID="cn.modelbest.cpm-harness"
DMG_VOLNAME="${PRODUCT_NAME}"
DEPOT_SLUG="cpm-harness"        # depot 上的**产品 slug**：服务端注册的标识，改了发布地址就 404，更名后保持原值
ARTIFACT_SLUG="cpm-o-desktop"   # 安装包**文件名**前缀：用户下载时看到的名字，跟产品名走，与上面的 depot slug 无关
DEPOT_PLATFORM="darwin-arm64"   # 目标平台 = depot 渠道名（GOOS-GOARCH）；select_target 改它，缺省 darwin-arm64
# 分发渠道地址：**这里不内置**（构建完全不需要它，只有发布脚本用得上）。
# 由发布脚本或环境变量给：没有地址时 depot_api 直接失败，不会去请求一个空地址。
DEPOT_URL="${DEPOT_URL:-}"
DEPOT_DOWNLOAD_BASE="${DEPOT_DOWNLOAD_BASE:-}"
RELEASE_ENV_FILE="${CPM_RELEASE_ENV:-${HOME}/.config/cpm-harness/release.env}"

# release_env_value <键名>：从 release.env 里取 `KEY=值` 的最后一行（可带 export、可带成对引号）。
# 与 load_depot_token 的读法同源，但**保留值里的空格**（签名身份里有空格），所以只去首尾空白与外层引号。
# 定义必须在下面那几个赋值之前：lib.sh 是 source 进来的，顺着往下执行。
release_env_value() {
  [ -f "${RELEASE_ENV_FILE}" ] || return 0
  sed -n "s/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}$1=//p" "${RELEASE_ENV_FILE}" | tail -1 \
    | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}

# 签名身份：登录钥匙串里的 Developer ID Application 证书。**这里不内置任何证书名**——
# 它是发行方专属配置：环境变量 CPM_SIGN_IDENTITY，或写进 ${RELEASE_ENV_FILE}（发版凭据的既定位置，chmod 600）：
#   CPM_SIGN_IDENTITY="Developer ID Application: <名字> (<TeamID>)"
# 都没有 = 空 = 没有签名身份：要出正式包时 build.sh 预检当场报错并指路，**绝不静默退化成 ad-hoc**（--adhoc 得自己显式加）。
SIGN_IDENTITY="${CPM_SIGN_IDENTITY:-$(release_env_value CPM_SIGN_IDENTITY)}"
# 期望的 Team ID：缺省从签名身份串末尾的 (XXXXXXXXXX) 里取——换了 CPM_SIGN_IDENTITY 就自动跟着换，
# 用自己证书的人不必再设第二个变量。身份串里取不到（证书指纹 / 自定义写法）时用 CPM_TEAM_ID 显式指定；
# 两者都没有则留空，由真正用到它的签名校验当场报错（见 build.sh verify_signature），绝不放空断言过去。
TEAM_ID_EXPECTED="${CPM_TEAM_ID:-$(printf '%s' "${SIGN_IDENTITY}" | sed -n 's/.*(\([A-Z0-9][A-Z0-9]*\))[[:space:]]*$/\1/p')}"

# 内置 Node 运行时：固定一个 22 LTS 补丁版本，哈希取自官方 SHASUMS256.txt 并写死在这里——
# 下载可以走镜像，但只认这个哈希。升级：改两行 + 看 https://nodejs.org/dist/index.json。
NODE_VERSION="22.23.3"
NODE_TARBALL_SHA256="23b25245dcfb9af7262f8ff142e9e2e0af025368117329e7a7458a51e5922f53"
NODE_DIST_MIRRORS="${NODE_DIST_MIRRORS:-https://npmmirror.com/mirrors/node https://nodejs.org/dist}"
# npm / npx 不单独下载：取自上面这份 Node 压缩包的 lib/node_modules/npm（升级 Node 就一起升级）。

# ── 随包依赖（payload/runtime、payload/models）：全部固定版本 + 哈希，升级只改这里 ──
# 内置 Python：python-build-standalone（astral-sh）的 install_only_stripped 包，给 calculate 工具用，
# 也是 Shell 工具在用户没装 Python 时的兜底 python3。换版本：在
#   https://registry.npmmirror.com/-/binary/python-build-standalone/
# 选 tag → 该 tag 下 SHA256SUMS 里找 cpython-3.12.*-aarch64-apple-darwin-install_only_stripped.tar.gz 的哈希 → 改下面四行。
PY_VERSION="3.12.14"
PY_BUILD_TAG="20260924"
PY_TARBALL="cpython-${PY_VERSION}+${PY_BUILD_TAG}-aarch64-apple-darwin-install_only_stripped.tar.gz"
PY_TARBALL_SHA256="c2edb321cd32ec2b170df208db0446dccc4398db602ca27cf2079098fb1f7d9d"
# 下载源按顺序试（本机 GitHub 直连常超时，镜像优先）；都失败且装了 uv 时用 uv 兜底（见 build.sh ensure_python）
PY_DIST_MIRRORS="${PY_DIST_MIRRORS:-https://registry.npmmirror.com/-/binary/python-build-standalone https://github.com/astral-sh/python-build-standalone/releases/download}"
# calculate 的工具说明承诺支持 dateutil（relativedelta）：随包装纯 Python wheel。
# 每行「files.pythonhosted.org 的 /packages/ 之后的路径 + 空格 + sha256」（哈希取自 https://pypi.org/pypi/<包>/<版本>/json）
PY_WHEELS=(
  "ec/57/56b9bcc3c9c6a792fcbaf139543cee77261f3651ca9da0c93f5c1221264b/python_dateutil-2.9.0.post0-py2.py3-none-any.whl a8b2bc7bffae282281c8140a97d3aa9c14da0b136dfe83f850eea9a5f7470427"
  "b7/ce/149a00dd41f10bc29e5921b496af8b574d8413afcd5e30dfa0ed46c2cc5e/six-1.17.0-py2.py3-none-any.whl 4721f391ed90541fddacab5acf947aa0d3dc7d27b2e1e8eda2be8970586c3274"
)
# Linux / Windows 另带 tzdata（IANA 时区库的纯 Python 包）：Windows 没有系统时区库，Linux 精简系统（容器、最小安装）
# 可能没装 tzdata 包——calculate 的 zoneinfo.ZoneInfo("Asia/Shanghai") 会报 unknown_timezone。macOS 用系统自带的，不加。
PY_WHEELS_PORTABLE=(
  "0a/66/9a06c2227fedfd4919f0eaaa8b94377d9730882a7e4f95823c9a331ab5e1/tzdata-2026.6-py2.py3-none-any.whl 0a10eec6e13ef16b627fabed9a5f2ba61a62b1c67f327305f4e7e412a70b4aec"
)
PYPI_MIRRORS="${PYPI_MIRRORS:-https://mirrors.aliyun.com/pypi/packages https://pypi.tuna.tsinghua.edu.cn/packages https://files.pythonhosted.org/packages}"
# 随包模型：scripts/download-models.mjs 的单元名（版本与哈希在那个脚本里）。
# 人脸 face 不打包：insightface 权重是非商用许可。
BUNDLED_MODEL_UNITS="silero kws"

# ── 目标平台（docs/multiplatform.md）──────────────────────────
# depot 渠道名是 Go 风格 GOOS-GOARCH（darwin-amd64，不是 x86_64-apple-darwin / darwin-x64）。
# 每个平台的 Node / Python 压缩包都固定版本 + 哈希（Node 哈希取自官方 SHASUMS256.txt，Python 取自该发布的 SHA256SUMS）。
SUPPORTED_TARGETS="darwin-arm64 darwin-amd64 linux-amd64 windows-amd64"
# node_dist <平台>：打印「压缩包名（不含扩展名） 扩展名 sha256」
node_dist() {
  case "$1" in
    darwin-arm64)  echo "node-v${NODE_VERSION}-darwin-arm64 tar.gz ${NODE_TARBALL_SHA256}" ;;
    darwin-amd64)  echo "node-v${NODE_VERSION}-darwin-x64 tar.gz 8a677b0219178efd6eb0e475457c4afb452b521a92f6e67845a73bd85727f2a8" ;;
    linux-amd64)   echo "node-v${NODE_VERSION}-linux-x64 tar.xz df450af89261115ef9f9e3830c3eeb2cc9213b63c720b1af623cb5dcbe2e02de" ;;
    windows-amd64) echo "node-v${NODE_VERSION}-win-x64 zip 2b0ff57b049cda1bbcea2240eec20467018713c1efe1f7360c2681859b90ed71" ;;
    *) return 1 ;;
  esac
}
# py_dist <平台>：打印「python-build-standalone 三元组 sha256」（install_only_stripped，同一个 PY_VERSION / PY_BUILD_TAG）
py_dist() {
  case "$1" in
    darwin-arm64)  echo "aarch64-apple-darwin c2edb321cd32ec2b170df208db0446dccc4398db602ca27cf2079098fb1f7d9d" ;;
    darwin-amd64)  echo "x86_64-apple-darwin 7ea9761b9069c10b9a20531d568645849d604c59e9c7f11f6659f1e1790c968e" ;;
    linux-amd64)   echo "x86_64-unknown-linux-gnu 269b2c99e4db15b242bf01832f4fea1e8f1a664f273cff519393f296e9820b41" ;;
    windows-amd64) echo "x86_64-pc-windows-msvc c5bf8edfe858c1df9891be498b5bbc8761d383df5b9790658b088fea4870433a" ;;
    *) return 1 ;;
  esac
}
# select_target <平台>：设定本次构建 / 发布的目标平台（缺省 darwin-arm64：什么都不改，与历来一致）
TARGET="darwin-arm64"; TARGET_OS="darwin"; TARGET_ARCH="arm64"; RUST_TRIPLE="aarch64-apple-darwin"
select_target() {
  local t="$1" py
  case " ${SUPPORTED_TARGETS} " in *" ${t} "*) ;; *) die "不支持的目标平台：${t}（可选：${SUPPORTED_TARGETS}）" ;; esac
  TARGET="${t}"; TARGET_OS="${t%-*}"; TARGET_ARCH="${t#*-}"; DEPOT_PLATFORM="${t}"
  case "${t}" in
    darwin-arm64) RUST_TRIPLE="aarch64-apple-darwin" ;;
    darwin-amd64) RUST_TRIPLE="x86_64-apple-darwin" ;;
    linux-amd64) RUST_TRIPLE="x86_64-unknown-linux-gnu" ;;
    windows-amd64) RUST_TRIPLE="x86_64-pc-windows-msvc" ;;
  esac
  py="$(py_dist "${t}")"
  PY_TARBALL="cpython-${PY_VERSION}+${PY_BUILD_TAG}-${py%% *}-install_only_stripped.tar.gz"
  PY_TARBALL_SHA256="${py##* }"
}
# package_file <版本> [平台]：发到 depot 的那个安装包的文件名（darwin = DMG；linux = .deb；windows = NSIS 安装器）
# 前缀用 ARTIFACT_SLUG（文件名）而不是 DEPOT_SLUG（服务端产品 slug）：两者更名后已经分家
package_file() {
  local plat="${2:-${DEPOT_PLATFORM}}"
  case "${plat}" in
    darwin-*) echo "${ARTIFACT_SLUG}-$1-${plat}.dmg" ;;
    linux-*) echo "${ARTIFACT_SLUG}-$1-${plat}.deb" ;;
    windows-*) echo "${ARTIFACT_SLUG}-$1-${plat}-setup.exe" ;;
  esac
}
# 平台的中文叫法（发布说明、日志）
platform_label() {
  case "${1:-${DEPOT_PLATFORM}}" in
    darwin-arm64) echo "macOS Apple 芯片" ;;
    darwin-amd64) echo "macOS Intel" ;;
    linux-amd64) echo "Linux x86_64" ;;
    windows-amd64) echo "Windows x64" ;;
    *) echo "$1" ;;
  esac
}
# Linux / Windows 安装目录名与 .deb 包名
LINUX_PKG_NAME="cpmo-desktop"

# ── 输出 ─────────────────────────────────────────────────────
if [ -t 1 ]; then
  C_RESET=$'\033[0m'; C_DIM=$'\033[2m'; C_BOLD=$'\033[1m'
  C_GREEN=$'\033[32m'; C_RED=$'\033[31m'; C_YELLOW=$'\033[33m'; C_CYAN=$'\033[36m'
else
  C_RESET=""; C_DIM=""; C_BOLD=""; C_GREEN=""; C_RED=""; C_YELLOW=""; C_CYAN=""
fi
info() { printf '%s▶%s %s\n' "${C_CYAN}" "${C_RESET}" "$*"; }
ok()   { printf '%s✓%s %s\n' "${C_GREEN}" "${C_RESET}" "$*"; }
warn() { printf '%s!%s %s\n' "${C_YELLOW}" "${C_RESET}" "$*" >&2; }
die()  { printf '%s✗%s %s\n' "${C_RED}" "${C_RESET}" "$*" >&2; exit 1; }
dim()  { printf '%s%s%s\n' "${C_DIM}" "$*" "${C_RESET}"; }

need() { # need <命令> <缺失时的提示>
  command -v "$1" >/dev/null 2>&1 || die "缺少依赖：$1（$2）"
}

# ── 阶段计时（build.sh 末尾打印汇总） ──────────────────────
STEP_NAMES=()
STEP_SECS=()
_STEP_NAME=""
_STEP_T0=0
step() { # step <阶段名>：结束上一阶段并开始新阶段
  step_end
  _STEP_NAME="$1"
  _STEP_T0="$(date +%s)"
  printf '\n%s━━ %s%s\n' "${C_BOLD}" "$1" "${C_RESET}"
}
step_end() {
  if [ -n "${_STEP_NAME}" ]; then
    STEP_NAMES+=("${_STEP_NAME}")
    STEP_SECS+=("$(( $(date +%s) - _STEP_T0 ))")
    _STEP_NAME=""
  fi
}
step_summary() {
  step_end
  [ "${#STEP_NAMES[@]}" -gt 0 ] || return 0
  local i args=()
  for i in "${!STEP_NAMES[@]}"; do args+=("${STEP_NAMES[$i]}" "${STEP_SECS[$i]}"); done
  printf '\n%s阶段耗时%s\n' "${C_BOLD}" "${C_RESET}"
  # 中文按两列宽对齐（printf %-Ns 按字节数算，中文会错位）
  python3 - "${args[@]}" <<'PY'
import sys, unicodedata
a = sys.argv[1:]
rows = list(zip(a[0::2], a[1::2]))
w = lambda s: sum(2 if unicodedata.east_asian_width(c) in "WF" else 1 for c in s)
width = max([w(n) for n, _ in rows] + [4]) + 2
fmt = lambda sec: "%5ss" % sec if sec < 60 else "%5ss（%d 分 %02d 秒）" % (sec, sec // 60, sec % 60)
total = 0
for n, sec in rows:
    total += int(sec)
    print("  " + n + " " * (width - w(n)) + fmt(int(sec)))
print("  合计" + " " * (width - 4) + fmt(total))
PY
}

# ── 小工具 ───────────────────────────────────────────────────
file_size() { stat -f%z "$1" 2>/dev/null || stat -c%s "$1"; }
sha256_of() { # macOS 自带 shasum；Linux 构建镜像里是 sha256sum
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}'; else sha256sum "$1" | awk '{print $1}'; fi
}
copy_tree() { # copy_tree <源目录> <目标目录>：把源目录的内容拷进目标目录（软链原样保留）。macOS 用 ditto（行为与历来一致），其它平台 cp -a
  if [ "$(uname -s)" = "Darwin" ]; then
    ditto "$1" "$2"
  else
    mkdir -p "$2" && cp -a "$1/." "$2/"
  fi
}
human_size() { # human_size <字节数>
  awk -v b="$1" 'BEGIN{ split("B KB MB GB",u," "); i=1; while (b>=1024 && i<4) { b/=1024; i++ } printf (i==1?"%d %s":"%.1f %s"), b, u[i] }'
}
is_macho() { # is_macho <文件>：Mach-O（含 universal）返回 0
  case "$(file -b "$1" 2>/dev/null)" in
    Mach-O*) return 0 ;;
    *) return 1 ;;
  esac
}
json_get() { # json_get <json 文件> <python 表达式，变量名 d>
  python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); v=eval(sys.argv[2]); print("" if v is None else v)' "$1" "$2"
}
semver_ge() { # semver_ge <a> <b>：a >= b 返回 0（忽略 v 前缀；带预发布后缀的版本小于正式版）
  python3 - "$1" "$2" <<'PY'
import re, sys
def key(v):
    m = re.match(r'^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?', v.strip())
    if not m:
        sys.exit(2)
    pre = m.group(4)
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)), 0 if pre else 1, pre or "")
sys.exit(0 if key(sys.argv[1]) >= key(sys.argv[2]) else 1)
PY
}

# ── 公证凭据 ────────────────────────────────────────────────
# **只认钥匙串配置**（--keychain-profile）：所有 notarytool 调用一律走配置名，命令行里永远不出现 Apple ID 密码。
# 以前支持的 APPLE_ID / APPLE_PASSWORD（App 专用密码当 --password 参数传）在公证期间会出现在本机任何进程
# 都能看到的 ps 命令行里，2026-12-02 起移除，不再回退——CPM_NOTARY_PROFILE 只改**配置名**，不是密码入口。
# 配置名**这里不内置**（和签名身份同理，是发行方专属配置）：环境变量 CPM_NOTARY_PROFILE，
# 或写进 ${RELEASE_ENV_FILE}（chmod 600）：CPM_NOTARY_PROFILE="<你自己存的那份配置名>"。
# 没有配置名 = 没有公证凭据：要公证时当场报错并指路，绝不拿空配置名去问钥匙串（那只会报看不懂的错）。
# 首次配置（交互式，按提示输入 App 专用密码，密码不进命令行 / shell 历史）：见 NOTARY_SETUP_CMD。
NOTARY_PROFILE_NAME="${CPM_NOTARY_PROFILE:-$(release_env_value CPM_NOTARY_PROFILE)}"
NOTARY_ARGS=()
NOTARY_MODE=""
NOTARY_SETUP_CMD="xcrun notarytool store-credentials ${NOTARY_PROFILE_NAME:-<配置名>} --apple-id <AppleID> --team-id ${TEAM_ID_EXPECTED:-<TeamID>}"
NOTARY_MISSING=0   # load_notary_creds 失败时：1 = 钥匙串里没有这个配置；0 = 有配置但这次没校验成（网络 / 401 / 403，见 NOTARY_PROBE）
NOTARY_PROBE=""
# load_notary_creds：钥匙串里有 ${NOTARY_PROFILE_NAME} 这份配置就设好 NOTARY_ARGS 返回 0。
# 没配 CPM_NOTARY_PROFILE（配置名为空）时直接当「没有配置」返回 1，不去问钥匙串。
# 用 `notarytool history` 探测：只有「No Keychain password item found」才算没有配置；
# 网络 / 401 / 403 之类说明配置在，照样返回 0，由真正的公证步骤报出具体原因（doctor 另做在线校验）。
load_notary_creds() {
  NOTARY_ARGS=(); NOTARY_MISSING=0
  if [ -z "${NOTARY_PROFILE_NAME}" ]; then
    NOTARY_MISSING=1
    NOTARY_PROBE=""
    return 1
  fi
  NOTARY_PROBE="$(xcrun notarytool history --keychain-profile "${NOTARY_PROFILE_NAME}" --output-format json 2>&1)" || true
  if grep -q 'No Keychain password item found' <<<"${NOTARY_PROBE}"; then
    NOTARY_MISSING=1
    return 1
  fi
  NOTARY_ARGS=(--keychain-profile "${NOTARY_PROFILE_NAME}")
  NOTARY_MODE="钥匙串配置 ${NOTARY_PROFILE_NAME}"
  return 0
}
# notary_missing_hint：没有钥匙串配置时的一句指引（build.sh / check-signing.sh 共用）
notary_missing_hint() {
  if [ -z "${NOTARY_PROFILE_NAME}" ]; then
    printf '没有配置公证用的钥匙串配置名：设环境变量 CPM_NOTARY_PROFILE，或写进 %s（chmod 600）；配置本身用 %s 交互创建（按提示粘贴 App 专用密码）' "${RELEASE_ENV_FILE}" "${NOTARY_SETUP_CMD}"
    return 0
  fi
  printf '钥匙串里没有公证配置 %s：在终端交互执行 %s（按提示粘贴 App 专用密码）' "${NOTARY_PROFILE_NAME}" "${NOTARY_SETUP_CMD}"
}

# notary_failure_kind <notarytool 输出>：把失败归类，打印 agreement / credentials / other。
#   agreement   = HTTP 403「A required agreement is missing or has expired」：团队的 Apple 开发者协议待 Account Holder 签署，
#                 换任何凭据都一样被拒，别去轮换 App 专用密码（SIGNING.md §2.4）；
#   credentials = HTTP 401 / Unable to authenticate / invalid credentials：凭据问题（SIGNING.md §2.1）。
notary_failure_kind() {
  if grep -Eqi 'status code: 403|required agreement|agreement (is )?missing|agreement.*expired' <<<"$1"; then
    echo agreement
  elif grep -Eqi 'status code: 401|unable to authenticate|invalid credentials|unauthori[sz]ed' <<<"$1"; then
    echo credentials
  else
    echo other
  fi
}

notary_agreement_hint() {
  printf 'Apple 开发者协议待 Account Holder 签署（团队 %s）→ developer.apple.com/account 同意新协议，几分钟后重跑 doctor；这不是密码问题，不要轮换' "${TEAM_ID_EXPECTED}"
}

# notary_timeout_seconds：把 NOTARY_TIMEOUT（60m / 2h / 900s / 900）换算成秒，缺省 60 分钟。
notary_timeout_seconds() {
  local v="${NOTARY_TIMEOUT:-60m}"
  case "${v}" in
    *h) echo $(( ${v%h} * 3600 )) ;;
    *m) echo $(( ${v%m} * 60 )) ;;
    *s) echo "${v%s}" ;;
    *) echo "${v}" ;;
  esac
}

# notarize_path <zip|dmg> <日志目录>：提交公证并等待；非 Accepted 时拉 notarytool log 打印问题清单并失败。
# 2026-10-13 起不再用 `submit --wait`：notarytool 上传只认系统代理，大包经代理常见 abortedUpload / deadlineExceeded
# （0.2.22 第三次才传上、0.2.25 首次构建直接失败）。改为：提交失败且是上传中断就重试（最多 NOTARY_SUBMIT_ATTEMPTS=3 次，
# 第二次起加 --no-s3-acceleration），拿到 submission id 后用 `notarytool info` 每 30 秒轮询到 Accepted / Invalid / Rejected
# 或超时（NOTARY_TIMEOUT，缺省 60m）。失败归类与 log 拉取照旧。
notarize_path() {
  local target="$1" logdir="$2" out rc status id attempt max_attempts deadline
  [ "${#NOTARY_ARGS[@]}" -gt 0 ] || die "内部错误：未加载公证凭据"
  mkdir -p "${logdir}"
  out="${logdir}/notary-$(basename "${target}").json"
  info "提交公证：$(basename "${target}")（$(human_size "$(file_size "${target}")")，通常 2–10 分钟）"
  local extra=()
  [ "${NOTARY_NO_S3_ACCEL:-0}" = "1" ] && extra+=(--no-s3-acceleration)
  max_attempts="${NOTARY_SUBMIT_ATTEMPTS:-3}"
  id=""; rc=0
  for attempt in $(seq 1 "${max_attempts}"); do
    set +e
    xcrun notarytool submit "${target}" "${NOTARY_ARGS[@]}" ${extra[@]+"${extra[@]}"} \
      --output-format json >"${out}" 2>"${out}.stderr"
    rc=$?
    set -e
    id="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("id",""))' "${out}" 2>/dev/null || true)"
    [ -n "${id}" ] && break
    if grep -q -E 'abortedUpload|deadlineExceeded|timed out|Timeout|connection was lost|network connection' "${out}.stderr" 2>/dev/null; then
      warn "上传中断（第 ${attempt}/${max_attempts} 次，notarytool 退出码 ${rc}）——系统代理下常见；$( [ "${attempt}" -lt "${max_attempts}" ] && echo '关闭 S3 加速后重试' || echo '已达重试上限')"
      extra=(--no-s3-acceleration)
      continue
    fi
    break
  done
  status=""
  if [ -n "${id}" ]; then
    dim "  submission id=${id}，轮询公证状态（最长 ${NOTARY_TIMEOUT:-60m}）"
    deadline=$(( $(date +%s) + $(notary_timeout_seconds) ))
    while :; do
      set +e
      xcrun notarytool info "${id}" "${NOTARY_ARGS[@]}" --output-format json >"${out}" 2>>"${out}.stderr"
      set -e
      status="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("status",""))' "${out}" 2>/dev/null || true)"
      case "${status}" in
        Accepted|Invalid|Rejected) break ;;
      esac
      if [ "$(date +%s)" -ge "${deadline}" ]; then
        warn "等待公证结果超时（${NOTARY_TIMEOUT:-60m}），最后状态「${status:-?}」"
        break
      fi
      sleep 30
    done
  fi
  dim "  submission id=${id:-?} status=${status:-?}（notarytool 退出码 ${rc}）"
  if [ "${status}" != "Accepted" ]; then
    sed 's/^/    /' "${out}.stderr" >&2 || true
    if [ "$(notary_failure_kind "$(cat "${out}.stderr" "${out}" 2>/dev/null)")" = "agreement" ]; then
      die "$(notary_agreement_hint) → SIGNING.md §2.4"
    fi
    if [ -n "${id}" ]; then
      warn "公证未通过，拉取 notarytool log ${id}："
      xcrun notarytool log "${id}" "${NOTARY_ARGS[@]}" "${logdir}/notary-log-${id}.json" >/dev/null 2>&1 || true
      if [ -f "${logdir}/notary-log-${id}.json" ]; then
        python3 - "${logdir}/notary-log-${id}.json" <<'PY' >&2 || true
import json, sys
log = json.load(open(sys.argv[1]))
print("    statusSummary:", log.get("statusSummary"))
for i in log.get("issues") or []:
    print("    [%s] %s\n      %s" % (i.get("severity"), i.get("path"), i.get("message")))
PY
      fi
    fi
    die "Apple 公证未通过：$(basename "${target}")（完整记录在 ${logdir}）"
  fi
  ok "公证通过：$(basename "${target}")"
}

# staple_retry <路径>：装订公证票。stapler 取票走 Apple 的网络服务，偶尔报
# `The staple and validate action failed! Error 68.`（0.2.70 构建实际遇到——
# 同一份 .app 十秒后手动重跑即成功）。瞬时失败重试有界退避，最终失败照常 die。
staple_retry() {
  local target="$1" out rc attempt max_attempts=4 delay=5
  for attempt in $(seq 1 "${max_attempts}"); do
    set +e
    out="$(xcrun stapler staple "${target}" 2>&1)"
    rc=$?
    set -e
    if [ "${rc}" -eq 0 ]; then
      printf '%s\n' "${out}" | tail -1 | sed 's/^/    /'
      return 0
    fi
    if [ "${attempt}" -lt "${max_attempts}" ]; then
      warn "stapler staple 第 ${attempt}/${max_attempts} 次失败（退出码 ${rc}）——瞬时服务故障，${delay} 秒后重试：$(printf '%s' "${out}" | tail -1)"
      sleep "${delay}"
      delay=$(( delay + 5 ))
    fi
  done
  printf '%s\n' "${out}" | sed 's/^/    /' >&2
  die "stapler staple 失败（重试 ${max_attempts} 次仍失败）：$(basename "${target}")"
}

# ── LaunchServices / Spotlight：别让构建中间产物被当成「已安装的 App」 ─────────
# Spotlight 收录到的 .app 会被登记进 LaunchServices，之后 Spotlight / 启动台都能搜到并打开它。
# tauri build 在 target/ 下产出的只是壳（没有 cpm-node、没有 Resources/app），被误开就是「找不到内置 Node 运行时」。
# 对策：中间产物用完即删并注销；组装目录放在 *.noindex 里（Spotlight 不收录 .noindex 目录）；门禁挂载的卷卸载前注销。
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
# 调试壳（dev/run-fake.sh、dev/test-shell.sh）：tauri build --debug 的原始产物，与移出后的存放目录
FAKE_APP_BUILT="${SRC_TAURI}/target/debug/bundle/macos/${APP_NAME}"
FAKE_APP_DIR="${SRC_TAURI}/target/debug/app.noindex"
# 调试壳编译进去的「产品首页」（CPM_HOMEPAGE_URL，壳的「打开下载页」用它）：
# 回归要断言「点了就去这个地址」，所以得是个固定值；用示例域名，不把真实站点写进仓库。
# run-fake.sh 注入、test-shell.sh 据此断言——两边必须同一个值，所以放在这里。
FAKE_HOMEPAGE_URL="https://downloads.example.com/cpmo-desktop"

ls_unregister() { # ls_unregister <路径…>：从 LaunchServices 注销（路径已不存在也能注销；失败不致命）
  [ -x "${LSREGISTER}" ] || return 0
  local p
  for p in "$@"; do
    [ -n "${p}" ] && "${LSREGISTER}" -u "${p}" >/dev/null 2>&1 || true
  done
}

# ls_purge_stale：注销本产品在 LaunchServices 里的过期登记——路径已不存在的，或落在构建中间目录
# （desktop/src-tauri/target/、${CACHE_DIR}、门禁挂载点 /tmp/cpm-dmg-verify.*）里的。正常安装的 App 不动。
ls_purge_stale() {
  [ -x "${LSREGISTER}" ] || return 0
  local stale n=0 p
  stale="$("${LSREGISTER}" -dump 2>/dev/null | python3 -c '
import os, re, sys
bundle_id, roots = sys.argv[1], [r for r in sys.argv[2:] if r]
def flush(path, ident):
    if not path or ident != bundle_id or not path.endswith(".app"):
        return
    real = os.path.realpath(path)
    inside = any(real == r or real.startswith(r.rstrip("/") + "/") for r in roots)
    gate = re.match(r"^(/private)?/tmp/cpm-dmg-verify\.", path) is not None
    if inside or gate or not os.path.exists(path):
        print(path)
path = ident = None
for line in sys.stdin:
    if line.startswith("-" * 20):
        flush(path, ident); path = ident = None
    elif line.startswith("path:"):
        path = re.sub(r"\s+\(0x[0-9a-f]+\)\s*$", "", line[5:].strip())
    elif line.startswith("identifier:"):
        ident = line.split(":", 1)[1].strip()
flush(path, ident)
' "${BUNDLE_ID}" "$(cd "${SRC_TAURI}" && pwd -P)/target" "$(mkdir -p "${CACHE_DIR}" && cd "${CACHE_DIR}" && pwd -P)" || true)"
  while IFS= read -r p; do
    [ -n "${p}" ] || continue
    ls_unregister "${p}"
    n=$((n + 1))
    dim "  注销过期登记：${p}"
  done <<<"${stale}"
  [ "${n}" -eq 0 ] || ok "LaunchServices：注销了 ${n} 条中间产物 / 已删除路径的登记"
}

# ls_report_residue：Spotlight 里还能搜到 target/ 或 stage 下的本产品 .app 就告警（构建 / 自测收尾时调用）
ls_report_residue() {
  local hits p bad=0 others=""
  hits="$(mdfind "kMDItemCFBundleIdentifier == '${BUNDLE_ID}'" 2>/dev/null || true)"
  while IFS= read -r p; do
    [ -n "${p}" ] || continue
    case "${p}" in
      "${SRC_TAURI}/target/"*|"${CACHE_DIR}/"*|*"/cpm-harness-desktop/stage/"*)
        bad=$((bad + 1))
        if [ -e "${p}" ]; then
          warn "Spotlight 能搜到构建中间产物：${p}（这不是安装包里的 App，别从这里打开；删掉它，或 lsregister -u）"
        else
          warn "Spotlight 索引还没刷新：${p}（文件已删，稍后会自动消失）"
        fi ;;
      *) others="${others}${others:+、}${p}" ;;
    esac
  done <<<"${hits}"
  [ "${bad}" -eq 0 ] && ok "Spotlight 里没有 target/ 或 stage 下的中间产物${others:+（能搜到的只有：${others}）}"
  return 0
}

# ── Gatekeeper 门禁 ─────────────────────────────────────────
# detach_stale_volumes [dmg]：卸载本脚本自己留下的挂载——镜像来自 desktop/out、~/.cache/cpm-harness-desktop，
# 或正是这次要打 / 要验的那个 DMG（同一个镜像已挂着时，hdiutil 会复用旧挂载、-ov 覆盖也会失败，验到的就是旧包）。
# 用户自己挂的同名卷（比如 ~/Downloads 里下载的安装包）不动：门禁挂在独立的 /tmp 挂载点，不受它影响。
detach_stale_volumes() {
  local target="${1:-}" img mp
  while IFS=$'\t' read -r img mp; do
    [ -n "${mp}" ] || continue
    case "${img}" in
      "${OUT_DIR}/"*|"${CACHE_DIR}/"*|"${target:-/nonexistent}")
        warn "卸载残留卷：${mp}（${img}）"
        ls_unregister "${mp}/${APP_NAME}"
        /usr/bin/hdiutil detach "${mp}" -quiet 2>/dev/null || /usr/bin/hdiutil detach "${mp}" -force -quiet 2>/dev/null || true ;;
      *)
        case "${mp}" in
          "/Volumes/${DMG_VOLNAME}"|"/Volumes/${DMG_VOLNAME} "[0-9]*)
            dim "  另有同名卷 ${mp}（${img}，不是本次构建的）：门禁挂在独立挂载点，不受影响，不动它" ;;
        esac ;;
    esac
  done < <(/usr/bin/hdiutil info -plist 2>/dev/null | python3 -c '
import plistlib, sys
try:
    info = plistlib.loads(sys.stdin.buffer.read())
except Exception:
    sys.exit(0)
for image in info.get("images", []):
    for entity in image.get("system-entities", []):
        if entity.get("mount-point"):
            print("%s\t%s" % (image.get("image-path", ""), entity["mount-point"]))
' || true)
}

# 门禁挂载的卷：卸载前先从 LaunchServices 注销里面的 .app（挂载的卷会被登记，卸载后留下一条指向
# /tmp/cpm-dmg-verify.* 的死登记）。verify_dmg 正常收尾会调；脚本中途失败/被打断时由调用方的 EXIT trap 调。
GATE_MOUNT=""
gate_cleanup() {
  local mp="${GATE_MOUNT}"
  [ -n "${mp}" ] || return 0
  GATE_MOUNT=""
  ls_unregister "${mp}/${APP_NAME}"
  if [ -d "${mp}" ]; then
    /usr/bin/hdiutil detach "${mp}" -quiet 2>/dev/null || /usr/bin/hdiutil detach "${mp}" -force -quiet 2>/dev/null || true
    rmdir "${mp}" 2>/dev/null || true
  fi
  ls_unregister "${mp}/${APP_NAME}"
}

# verify_dmg <dmg> [--signed|--adhoc]：发布前的硬门禁。全部通过才返回 0。
#   正式包（默认）：DMG 校验和 + 签名 + 票据 + spctl(open) 必须 source=Notarized Developer ID；
#                   挂载后 .app 的 codesign --deep --strict + stapler validate + spctl(exec)。
#   --signed：Developer ID 签名但未公证的自测包——只查校验和与签名完整性。
#   --adhoc：ad-hoc 自测包——只查 DMG 校验和与 .app 结构/签名完整性。
DMG_APP_VERSION=""      # verify_dmg 挂载时顺便读出：.app 的 CFBundleShortVersionString
DMG_PAYLOAD_VERSION=""  # 以及 Resources/app/app-version.json 的 version
DMG_PAYLOAD_CHANNEL=""  # 与 channel（必须等于 DEPOT_PLATFORM）
verify_dmg() {
  local dmg="$1" mode="${2:-full}" out mp app app_ok=1
  DMG_APP_VERSION=""; DMG_PAYLOAD_VERSION=""
  [ -f "${dmg}" ] || die "未找到 DMG：${dmg}"
  info "门禁：$(basename "${dmg}")（${mode}）"
  /usr/bin/hdiutil verify "${dmg}" >/dev/null 2>&1 || die "DMG 校验和无效"
  ok "hdiutil verify 通过"
  if [ "${mode}" != "--adhoc" ]; then
    /usr/bin/codesign --verify --strict --verbose=2 "${dmg}" 2>&1 | sed 's/^/    /'
    /usr/bin/codesign --verify --strict "${dmg}" 2>/dev/null || die "DMG 签名无效"
    ok "DMG 签名有效"
  fi
  if [ "${mode}" = "full" ]; then
    out="$(xcrun stapler validate "${dmg}" 2>&1)" || { printf '%s\n' "${out}" | sed 's/^/    /'; die "DMG 没有有效的公证票据"; }
    printf '%s\n' "${out}" | tail -1 | sed 's/^/    /'
    out="$(spctl -a -t open --context context:primary-signature -v "${dmg}" 2>&1)" || true
    printf '%s\n' "${out}" | sed 's/^/    /'
    if ! grep -q 'source=Notarized Developer ID' <<<"${out}"; then
      if grep -q 'Insufficient Context' <<<"${out}"; then
        die "spctl 报 Insufficient Context：本机连不上 Apple 评估服务（离线），不是被拒——联网后重跑门禁"
      fi
      die "DMG 未通过 Gatekeeper（需要 source=Notarized Developer ID）"
    fi
    ok "DMG：Notarized Developer ID"
  fi

  detach_stale_volumes "${dmg}"
  mp="$(mktemp -d /tmp/cpm-dmg-verify.XXXXXX)"
  GATE_MOUNT="${mp}"   # 中途被打断时由 gate_cleanup（EXIT trap）卸载
  /usr/bin/hdiutil attach "${dmg}" -readonly -nobrowse -noautoopen -mountpoint "${mp}" >/dev/null \
    || { rmdir "${mp}" 2>/dev/null; GATE_MOUNT=""; die "DMG 挂载失败"; }
  app="${mp}/${APP_NAME}"
  if [ ! -d "${app}" ]; then
    warn "DMG 里没有 ${APP_NAME}"; app_ok=0
  elif [ ! -L "${mp}/Applications" ]; then
    warn "DMG 里缺 /Applications 快捷方式"; app_ok=0
  else
    DMG_APP_VERSION="$(plutil -extract CFBundleShortVersionString raw "${app}/Contents/Info.plist" 2>/dev/null || true)"
    DMG_PAYLOAD_VERSION="$(json_get "${app}/Contents/Resources/app/app-version.json" 'd["version"]' 2>/dev/null || true)"
    dim "  .app 版本 ${DMG_APP_VERSION:-?} · app-version.json ${DMG_PAYLOAD_VERSION:-?}"
    # 架构：壳与 cpm-node 必须是目标平台的架构（darwin-amd64 的包里混进 arm64 = Intel Mac 上打不开）
    local want_arch got_arch b
    case "${DEPOT_PLATFORM}" in darwin-amd64) want_arch=x86_64 ;; *) want_arch=arm64 ;; esac
    for b in "${MAIN_BINARY}" "${NODE_BINARY}"; do
      got_arch="$(lipo -archs "${app}/Contents/MacOS/${b}" 2>/dev/null || true)"
      grep -qw "${want_arch}" <<<"${got_arch}" || { warn "MacOS/${b} 的架构是 ${got_arch:-?}，不是 ${want_arch}（${DEPOT_PLATFORM}）"; app_ok=0; }
    done
    DMG_PAYLOAD_CHANNEL="$(json_get "${app}/Contents/Resources/app/app-version.json" 'd.get("channel", "")' 2>/dev/null || true)"
    [ "${DMG_PAYLOAD_CHANNEL}" = "${DEPOT_PLATFORM}" ] || { warn "app-version.json 的渠道是 ${DMG_PAYLOAD_CHANNEL:-?}，不是 ${DEPOT_PLATFORM}"; app_ok=0; }
    /usr/bin/codesign --verify --deep --strict --verbose=2 "${app}" 2>&1 | tail -2 | sed 's/^/    /'
    /usr/bin/codesign --verify --deep --strict "${app}" 2>/dev/null || { warn ".app 签名校验失败"; app_ok=0; }
    if [ "${mode}" = "full" ]; then
      out="$(xcrun stapler validate "${app}" 2>&1)" || app_ok=0
      printf '%s\n' "${out}" | tail -1 | sed 's/^/    /'
      grep -q 'The validate action worked' <<<"${out}" || { warn ".app 没有装订公证票（拖进「应用程序」后断网首启会被拦）"; app_ok=0; }
      out="$(spctl -a -t exec -vv "${app}" 2>&1)" || true
      printf '%s\n' "${out}" | sed 's/^/    /'
      grep -q 'source=Notarized Developer ID' <<<"${out}" || { warn ".app 未通过 Gatekeeper（exec）"; app_ok=0; }
    fi
  fi
  gate_cleanup
  [ "${app_ok}" -eq 1 ] || die "DMG 内的 ${APP_NAME} 未通过门禁"
  case "${mode}" in
    full) ok "DMG 与 ${APP_NAME} 均通过 Gatekeeper 门禁（已装订，离线首启可用）" ;;
    --signed) ok "DMG 与 ${APP_NAME} 签名完整（未公证：别人机器上首启会被 Gatekeeper 拦，别发出去）" ;;
    *) ok "DMG 结构与 .app 签名完整（ad-hoc 自测包，未公证，别发出去）" ;;
  esac
}

# verify_deb_file <deb> <版本> <渠道>：在任何机器上（macOS 没有 dpkg）用 Python 拆 .deb 核对——
# ar 结构、control 的 Package / Version / Architecture、包内 app-version.json 的版本与渠道、壳 / cpm-node / sidecar 入口在不在。
# 读出的版本放进 DMG_APP_VERSION / DMG_PAYLOAD_VERSION（与 verify_dmg 同名，publish.sh 统一核对）。
verify_deb_file() {
  local out res
  # 输出写临时文件而不是 $(…)：bash 3.2 解析命令替换里的 here-doc 会被里面的括号 / 引号带偏
  res="$(mktemp)"
  python3 - "$1" "$2" "$3" "${LINUX_PKG_NAME}" "${MAIN_BINARY}" "${NODE_BINARY}" >"${res}" 2>&1 <<'PY' || { out="$(cat "${res}")"; rm -f "${res}"; die ".deb 门禁没过：${out}"; }
import io, json, lzma, gzip, sys, tarfile
deb, ver, channel, pkg, shell, node = sys.argv[1:7]
data = open(deb, "rb").read()
if data[:8] != b"!<arch>\n":
    sys.exit("不是 ar 归档（.deb）")
members, off = {}, 8
while off + 60 <= len(data):
    hdr = data[off:off + 60]
    name = hdr[:16].decode().strip().rstrip("/")
    size = int(hdr[48:58].decode().strip())
    members[name] = data[off + 60:off + 60 + size]
    off += 60 + size + (size & 1)
def opentar(blob, name):
    if name.endswith(".xz"): blob = lzma.decompress(blob)
    elif name.endswith(".gz"): blob = gzip.decompress(blob)
    elif name.endswith(".zst"): sys.exit("zstd 压缩的 .deb 这里拆不开")
    return tarfile.open(fileobj=io.BytesIO(blob))
ctl_name = next((n for n in members if n.startswith("control.tar")), None)
dat_name = next((n for n in members if n.startswith("data.tar")), None)
if "debian-binary" not in members or not ctl_name or not dat_name:
    sys.exit("缺 debian-binary / control.tar / data.tar：%s" % ", ".join(members))
ctl = opentar(members[ctl_name], ctl_name)
fields = {}
for line in ctl.extractfile("./control").read().decode().splitlines():
    if ":" in line and not line.startswith(" "):
        k, v = line.split(":", 1); fields[k.strip()] = v.strip()
bad = []
if fields.get("Package") != pkg: bad.append("Package=%s" % fields.get("Package"))
if fields.get("Version") != ver: bad.append("Version=%s（期望 %s）" % (fields.get("Version"), ver))
if fields.get("Architecture") != "amd64": bad.append("Architecture=%s" % fields.get("Architecture"))
dat = opentar(members[dat_name], dat_name)
names = set(m.name for m in dat.getmembers())
root = "./opt/%s/" % pkg
for f in (shell, node, "resources/app/packages/admin-server/dist/desktop.js", "resources/app/app-version.json"):
    if root + f not in names: bad.append("缺 /opt/%s/%s" % (pkg, f))
av = json.loads(dat.extractfile(root + "resources/app/app-version.json").read())
if av.get("version") != ver: bad.append("app-version.json version=%s" % av.get("version"))
if av.get("channel") != channel: bad.append("app-version.json channel=%s" % av.get("channel"))
if bad:
    sys.exit("；".join(bad))
print("%s\t%s\t%d" % (fields.get("Version"), av.get("version"), len(names)))
PY
  out="$(cat "${res}")"; rm -f "${res}"
  DMG_APP_VERSION="$(cut -f1 <<<"${out}")"
  DMG_PAYLOAD_VERSION="$(cut -f2 <<<"${out}")"
  ok ".deb 结构完整：control Version ${DMG_APP_VERSION} · app-version.json ${DMG_PAYLOAD_VERSION}（$3）· $(cut -f3 <<<"${out}") 个条目"
}

# ── depot ───────────────────────────────────────────────────
# DEPOT_TOKEN 来源（先到先得；DEPOT_TOKEN_SOURCE 记下来源，只打印来源不打印值）：
#   环境变量 CPM_DEPOT_TOKEN（本项目显式覆盖）→ ~/.config/cpm-harness/release.env（专用 key ci-cpm-harness）
#   → 环境变量 DEPOT_TOKEN → ~/.zshrc 里的 export
# 专用文件排在通用 DEPOT_TOKEN 之前：~/.zshrc 常全局 export 别的项目的 DEPOT_TOKEN，交互终端里会顶掉专用 key。
load_depot_token() {
  local tok=""
  DEPOT_TOKEN_SOURCE=""
  if [ -n "${CPM_DEPOT_TOKEN:-}" ]; then
    tok="${CPM_DEPOT_TOKEN}"
    DEPOT_TOKEN_SOURCE="环境变量 CPM_DEPOT_TOKEN"
  fi
  if [ -z "${tok}" ] && [ -f "${RELEASE_ENV_FILE}" ]; then
    tok="$(sed -n 's/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}DEPOT_TOKEN=//p' "${RELEASE_ENV_FILE}" | tail -1 | tr -d "\"'[:space:]")"
    [ -n "${tok}" ] && DEPOT_TOKEN_SOURCE="${RELEASE_ENV_FILE}"
  fi
  if [ -z "${tok}" ] && [ -n "${DEPOT_TOKEN:-}" ]; then
    tok="${DEPOT_TOKEN}"
    DEPOT_TOKEN_SOURCE="环境变量 DEPOT_TOKEN"
  fi
  if [ -z "${tok}" ] && [ -f "${HOME}/.zshrc" ]; then
    tok="$(sed -n 's/^export DEPOT_TOKEN=//p' "${HOME}/.zshrc" | tail -1 | tr -d "\"'[:space:]")"
    [ -n "${tok}" ] && DEPOT_TOKEN_SOURCE="~/.zshrc"
  fi
  [ -n "${tok}" ] || return 1
  DEPOT_TOKEN="${tok}"
  return 0
}

# depot_api <METHOD> <path> [json-body]：打印 data 部分的 JSON；code!=0 或网络错误时失败（HTTP 恒 200，必须看 code）
depot_api() {
  local method="$1" path="$2" body="${3:-}" resp
  [ -n "${DEPOT_URL}" ] || { warn "没有配置分发渠道地址（DEPOT_URL）：发布脚本应当提供它"; return 1; }
  local args=(-sS --max-time 60 -X "${method}" "${DEPOT_URL%/}/api/v1${path}" -H "Authorization: Bearer ${DEPOT_TOKEN}")
  [ -n "${body}" ] && args+=(-H 'Content-Type: application/json' --data-binary "${body}")
  resp="$(curl -f "${args[@]}")" || { warn "depot 请求失败：${method} ${path}（网络/HTTP 层）"; return 1; }
  python3 -c '
import json, sys
raw, label = sys.argv[1], sys.argv[2]
try:
    r = json.loads(raw)
except ValueError:
    sys.exit("[depot] 响应不是 JSON：%s：%s" % (label, raw[:200]))
if r.get("code") != 0:
    sys.exit("[depot] %s 失败：code=%s msg=%s" % (label, r.get("code"), r.get("msg")))
json.dump(r.get("data"), sys.stdout, ensure_ascii=False)
' "${resp}" "${method} ${path}"
}
