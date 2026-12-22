# ============================================================
# CPM-o Desktop 的 Linux 构建镜像（linux-amd64 原生 + windows-amd64 交叉）
#
#   镜像名：cpmod-desktop-build:<短标签>，当前 cpmod-desktop-build:20261201
#
#   docker build -f desktop/ci/linux-build.Dockerfile -t cpmod-desktop-build:20261201 desktop/ci
#   （构建上下文只要 desktop/ci，镜像里不放源码；源码由调用方 -v "$PWD":/src 挂进去）
#
#   **下载源缺省全是上游官方站点**（ubuntu.com / static.rust-lang.org / crates.io / nodejs.org / registry.npmjs.org）。
#   网络到不了上游、或想走镜像加速的构建机，用 --build-arg 换，镜像内容不变：
#     docker build -f desktop/ci/linux-build.Dockerfile \
#       --build-arg BASE_IMAGE=<registry>/library/ubuntu:22.04 \
#       --build-arg APT_MIRROR=http://<host>/ubuntu \
#       --build-arg RUSTUP_INIT_URL=https://<host>/rustup-init.sh \
#       --build-arg RUSTUP_DIST_SERVER=https://<host> \
#       --build-arg RUSTUP_UPDATE_ROOT=https://<host>/rustup \
#       --build-arg CARGO_SPARSE_REGISTRY=sparse+https://<host>/index/ \
#       --build-arg NODE_DIST_BASE=https://<host>/-/binary/node \
#       --build-arg NPM_REGISTRY=https://<host> \
#       -t cpmod-desktop-build:<标签> desktop/ci
#   （本仓的内部构建机用哪几个镜像站，记在内部发版手册里，不写进这个文件。）
#
# 内容：
#   - ubuntu:22.04（glibc 2.35 基线：在这里编出来的 cpm-harness 在 22.04 及更新的发行版上都能跑）
#   - Tauri 2 Linux 构建依赖（webkit2gtk-4.1 / gtk3 / ayatana-appindicator / rsvg / xdo / ssl）
#   - 打包：dpkg-dev + fakeroot（.deb）、patchelf、file、zstd、xz
#   - 验证：xvfb + xauth + x11-apps + imagemagick（`xvfb-run` 起壳、`import -window root` 截图）+ 文泉驿正黑（截图里的中文）
#     + xdotool / xcompmgr（desktop/ci/linux-xvfb-smoke.sh：找窗口、发快捷键、给 Xvfb 补合成器）
#   - Windows 交叉：clang/lld/llvm（clang-cl、lld-link、llvm-lib、llvm-rc，PATH 里放 /usr/lib/llvm-14/bin）+ cargo-xwin
#     + rustup target x86_64-pc-windows-msvc；MSVC CRT 与 Windows SDK 在镜像构建时就由 cargo-xwin 下好、缓存在 /opt/xwin
#     （XWIN_CACHE_DIR；运行期不再连微软）；nsis（makensis 出 Windows 安装器）；mingw objdump（看 PE 导入表）
#   - Rust 1.99.1、Node 22.23.3 + pnpm 11.7.0（下载源见上面的 --build-arg 列表）
#
# 运行期约定（CI 流水线与调它的脚本都按这个用）：
#   docker run --rm -v "$PWD":/src -w /src \
#     -v cpmod-cargo-registry:/usr/local/cargo/registry \
#     cpmod-desktop-build:20261201 bash -lc '…'
#   - 以 root 跑；产物落在挂进来的 /src 下，宿主上属主是 root（runner 本来就是 root）
#   - cargo 注册表缓存挂命名卷 cpmod-cargo-registry，免得每次重新下 crates
# ============================================================
# 基础镜像：缺省 Docker 官方库；拉不到 docker.io 的机器用 --build-arg BASE_IMAGE=<registry>/library/ubuntu:22.04
ARG BASE_IMAGE=ubuntu:22.04
FROM ${BASE_IMAGE}

ARG DEBIAN_FRONTEND=noninteractive
ARG RUST_VERSION=1.99.1
ARG NODE_VERSION=22.23.3
ARG PNPM_VERSION=11.7.0
ARG CARGO_XWIN_VERSION=0.24.2
# apt 镜像站（如 http://<host>/ubuntu）；留空 = 用镜像自带的官方 archive / security
ARG APT_MIRROR=""

RUN if [ -n "${APT_MIRROR}" ]; then \
      sed -i -e "s|http://archive.ubuntu.com/ubuntu|${APT_MIRROR}|g" \
             -e "s|http://security.ubuntu.com/ubuntu|${APT_MIRROR}|g" /etc/apt/sources.list; \
    fi \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl wget git python3 xz-utils zstd unzip jq rsync file patchelf \
      build-essential pkg-config dpkg-dev fakeroot \
      libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev libxdo-dev \
      xvfb xauth x11-apps x11-utils imagemagick dbus-x11 fonts-wqy-zenhei \
      nsis clang lld llvm binutils-mingw-w64-x86-64 \
 && rm -rf /var/lib/apt/lists/*

# Rust：rustup 与工具链缺省走官方 static.rust-lang.org，crates.io 用官方 sparse 索引
ARG RUSTUP_INIT_URL=https://sh.rustup.rs
ARG RUSTUP_DIST_SERVER=https://static.rust-lang.org
ARG RUSTUP_UPDATE_ROOT=https://static.rust-lang.org/rustup
# 非空时把 crates.io 整体换成这个 sparse 索引（如 sparse+https://<host>/index/）
ARG CARGO_SPARSE_REGISTRY=""
ENV RUSTUP_DIST_SERVER=${RUSTUP_DIST_SERVER} \
    RUSTUP_UPDATE_ROOT=${RUSTUP_UPDATE_ROOT} \
    RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    PATH=/usr/local/cargo/bin:/usr/lib/llvm-14/bin:/opt/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
RUN curl --proto '=https' --tlsv1.2 -sSf "${RUSTUP_INIT_URL}" -o /tmp/rustup-init.sh \
 && sh /tmp/rustup-init.sh -y --no-modify-path --profile minimal --default-toolchain "${RUST_VERSION}" \
      --target x86_64-pc-windows-msvc \
 && rm -f /tmp/rustup-init.sh \
 && rustup component add clippy rustfmt \
 && { \
      if [ -n "${CARGO_SPARSE_REGISTRY}" ]; then \
        printf '%s\n' \
          '[source.crates-io]' \
          "replace-with = 'mirror'" \
          '[source.mirror]' \
          "registry = \"${CARGO_SPARSE_REGISTRY}\""; \
      fi; \
      printf '%s\n' \
        '[net]' \
        'git-fetch-with-cli = true' \
        'retry = 5'; \
    } > "${CARGO_HOME}/config.toml" \
 && rustc --version && cargo --version

# cargo-xwin（Windows msvc 交叉：替我们拿 MSVC CRT + Windows SDK，配 clang-cl / lld-link）
RUN cargo install cargo-xwin --version "${CARGO_XWIN_VERSION}" --locked \
 && rm -rf "${CARGO_HOME}/registry" "${CARGO_HOME}/git"

# 预热 xwin 缓存：编一个空程序，让 cargo-xwin 把 CRT / SDK 下载并展开到 /opt/xwin（运行期不再连微软）。
# 同时验证 clang-cl / lld-link / llvm-lib 都找得到。
ENV XWIN_CACHE_DIR=/opt/xwin \
    XWIN_ARCH=x86_64
RUN mkdir -p /tmp/xwin-warm/src \
 && printf '[package]\nname = "xwin-warm"\nversion = "0.0.0"\nedition = "2021"\n' > /tmp/xwin-warm/Cargo.toml \
 && printf 'fn main() { println!("xwin ok"); }\n' > /tmp/xwin-warm/src/main.rs \
 && cd /tmp/xwin-warm \
 && cargo xwin build --release --target x86_64-pc-windows-msvc \
 && file target/x86_64-pc-windows-msvc/release/xwin-warm.exe \
 && cd / && rm -rf /tmp/xwin-warm "${CARGO_HOME}/registry" "${CARGO_HOME}/git" \
 && du -sh /opt/xwin

# Node 22（给 pnpm 与 Tauri CLI 用；版本与 desktop/scripts/lib.sh 的 NODE_VERSION 一致）+ pnpm
# 两个下载源缺省都是上游官方：nodejs.org/dist 与 registry.npmjs.org
ARG NODE_DIST_BASE=https://nodejs.org/dist
ARG NPM_REGISTRY=https://registry.npmjs.org
RUN curl -fsSL "${NODE_DIST_BASE}/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" -o /tmp/node.tar.xz \
 && mkdir -p /opt/node && tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1 && rm -f /tmp/node.tar.xz \
 && npm config set registry "${NPM_REGISTRY}" --location=global \
 && npm install -g "pnpm@${PNPM_VERSION}" \
 && node --version && npm --version && pnpm --version

# 冒烟验证用（desktop/ci/linux-xvfb-smoke.sh）：xdotool 找窗口 / 发快捷键，xcompmgr 给 Xvfb 补一个合成器（透明桌宠窗口要它）。
# 单独一层放在最后：加工具不让前面装 Rust / cargo-xwin / Node 的层失效
RUN apt-get update \
 && apt-get install -y --no-install-recommends xdotool xcompmgr \
 && rm -rf /var/lib/apt/lists/*

ENV npm_config_registry=${NPM_REGISTRY} \
    CARGO_TERM_COLOR=never

# 标记：流水线 / 脚本里看到它就知道跑在这个镜像里
LABEL org.opencontainers.image.title="cpmod-desktop-build" \
      org.opencontainers.image.description="CPM-o Desktop：Linux 原生 + Windows msvc 交叉构建（Tauri 2）"
RUN echo "cpmod-desktop-build rust=${RUST_VERSION} node=${NODE_VERSION} pnpm=${PNPM_VERSION} cargo-xwin=${CARGO_XWIN_VERSION}" > /etc/cpmod-desktop-build

WORKDIR /src
