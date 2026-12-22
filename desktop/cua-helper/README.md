# cua-helper

语音 CUA 模式的本机桌面动作层：Swift 常驻进程，stdin/stdout 走 JSON Lines，只用系统框架（AppKit / ApplicationServices / CoreGraphics）。Node 侧客户端见 `packages/core/src/plugins/cua/helper-client.ts`。

## 编译

```bash
bash desktop/cua-helper/build.sh   # → desktop/cua-helper/bin/cua-helper（本机架构，macOS 13+）
```

`Info.plist` 通过 `-sectcreate __TEXT __info_plist` 嵌进二进制：给进程一个 bundle id，并开 `CFBundleAllowMixedLocalizations`，让 `app.list` 的显示名跟随系统语言（「访达」「微信」）。

## 协议

- 启动：`{"ready":true,"version":"1"}`
- 请求：`{"id":1,"op":"app.open","name":"微信","dry":true}`
- 响应：`{"id":1,"ok":true,"result":{...},"ms":0.3}` / `{"id":1,"ok":false,"error":"app_not_found: ...","ms":0.1}`
- stdout 只有协议行，日志全在 stderr；请求按到达顺序串行执行。

**dry-run**：环境变量 `CUA_DRY_RUN=1` 或请求带 `"dry":true` —— 只解析参数（app 名、组合键、元素 id、菜单路径……）并返回将要做什么，不产生副作用。只读操作（observe / find / app.list / app.running / clipboard.get / wait / wait_for / permissions）在 dry 下照常执行。自动化测试必须开 dry。

## 操作一览

| 类别 | op |
|---|---|
| 基础 | `ping` `permissions` `permissions.request` `permissions.open(pane)` |
| 界面 | `observe(max_elements,max_depth)` `find(text,role?)` `ui.press/focus/set_value/scroll_to(id)` `ui.menu(path)` `wait_for(text,timeout_ms)` |
| 应用 | `app.list` `app.open(name\|bundle_id)` `app.activate` `app.hide` `app.quit(force?)` `app.running` |
| 窗口 | `window.focus(title?)` `window.close/minimize/zoom/fullscreen` `window.move(x,y)` `window.resize(w,h)` `window.tile(side)` |
| 键鼠 | `key.press(keys)` `key.type(text)` `mouse.move/click/double_click/right_click/drag/scroll` |
| 编辑 / 标签页 | `edit.copy/paste/cut/undo/redo/select_all` `tab.new/close/activate(index)` |
| 系统 | `clipboard.get/set` `volume.set(amount)` `volume.mute(on)` `volume.get` `media.play_pause/next/prev` `url.open(url)` `wait(ms)` |

坐标一律是全局屏幕坐标（左上角原点，与 AX frame 一致）。`observe` 返回的 `e1..eN` 在下一次 `observe` 前有效。

## 权限

`permissions` 返回五项系统权限状态（与 `packages/protocol/src/cua.ts` 的 `CuaPermissionStatus` 同键名）：

```json
{"accessibility":true,"screen_recording":false,"post_events":true,"input_monitoring":false,"microphone":true}
```

- `accessibility`：`AXIsProcessTrusted()`（辅助功能）；`observe` / `ui.*` / `window.*` 需要；
- `screen_recording`：`CGPreflightScreenCaptureAccess()`（屏幕录制）；`screenshot` / `screen.stream.*` 需要；
- `post_events`：`CGPreflightPostEventAccess()`（事件注入）；`mouse.*` / `key.*` / `media.*` 需要（辅助功能也覆盖）；
- `input_monitoring`：`CGPreflightListenEventAccess()`（输入监控）；
- `microphone`：`AVCaptureDevice.authorizationStatus(for: .audio) == .authorized`。

`permissions.request` 一次性请求全部权限：未授权时调用 `AXIsProcessTrustedWithOptions(prompt)`、`CGRequestScreenCaptureAccess()`、`CGRequestListenEventAccess()`、`CGRequestPostEventAccess()` 与 `AVCaptureDevice.requestAccess(for: .audio)`（最多等 1.5s），返回与 `permissions` 同形状的最新状态。`permissions.open(pane)` 打开系统设置对应隐私面板（`pane` 取 `accessibility` / `screen_recording` / `input_monitoring` / `post_events` / `microphone` / `automation`，或直接给 `Privacy_*` 标识），返回 `{"opened":true,"pane":…,"url":…}`；两个权限 op 都不需要辅助功能 / 录屏权限即可调用。

权限记在**负责进程**（启动 helper 的终端 / 桌面 app）名下，不是 helper 本身。缺权限时非 dry 请求报 `no_accessibility: ...`，dry 请求在描述里带 `requires` 和当前授权状态。
