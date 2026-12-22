#!/usr/bin/env bash
# 编译 cua-helper（本机架构即可）：bash desktop/cua-helper/build.sh → desktop/cua-helper/bin/cua-helper
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p "$DIR/bin"
swiftc -O -swift-version 5 \
  -target "$(uname -m)-apple-macos13.0" \
  -o "$DIR/bin/cua-helper" \
  "$DIR"/Sources/*.swift \
  -framework AppKit -framework ApplicationServices -framework CoreGraphics -framework ScreenCaptureKit -framework AVFoundation \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$DIR/Info.plist"
echo "built $DIR/bin/cua-helper"
