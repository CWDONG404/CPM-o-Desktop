// cua-helper：语音 CUA 模式的本机桌面动作层（常驻进程，stdin/stdout JSON Lines）。
//
// 请求  {"id":1,"op":"app.open","name":"微信","dry"?:true}   （id 是请求序号；ui.* 的元素 id 放在 element 里，如 {"id":7,"op":"ui.press","element":"e12"}）
// 响应  {"id":1,"ok":true,"result":{...},"ms":3.2} / {"id":1,"ok":false,"error":"bad_args: ...","ms":0.1}
// 启动  {"ready":true,"version":"1"}
//
// 线程模型：stdin 读线程 → 串行工作队列逐条执行（顺序回包）；主线程跑 NSApplication 事件循环，
// 让 NSWorkspace 的前台 app 等状态保持最新，并承载 NSAppleScript / NSEvent 这类要求主线程的调用。
// dry-run（环境变量 CUA_DRY_RUN=1 或请求 "dry":true）：只解析 / 校验参数并返回将要做什么，不产生任何副作用；
// 只读操作（observe / find / app.list / clipboard.get / wait 等）在 dry 下照常执行。
import AppKit
import Foundation

typealias Handler = (Ctx) throws -> Any

let handlers: [String: Handler] = [
    "ping": { _ in ["pong": true] },
    "permissions": opPermissions,
    "permissions.request": opPermissionsRequest,
    "permissions.open": opPermissionsOpen,

    "observe": opObserve,
    "screenshot": opScreenshot,
    "screen.stream.start": opScreenStreamStart,
    "screen.stream.stop": opScreenStreamStop,
    "screen.stream.status": opScreenStreamStatus,
    "screen.activity": opScreenActivity,
    "find": opFind,

    "app.list": opAppList,
    "app.open": opAppOpen,
    "app.activate": opAppActivate,
    "app.hide": opAppHide,
    "app.quit": opAppQuit,
    "app.running": opAppRunning,

    "window.focus": opWindow,
    "window.close": opWindow,
    "window.minimize": opWindow,
    "window.zoom": opWindow,
    "window.fullscreen": opWindow,
    "window.move": opWindow,
    "window.resize": opWindow,
    "window.tile": opWindow,

    "ui.press": opUiPress,
    "ui.focus": opUiFocus,
    "ui.set_value": opUiSetValue,
    "ui.scroll_to": opUiScrollTo,
    "ui.menu": opUiMenu,

    "mouse.move": opMouse,
    "mouse.click": opMouse,
    "mouse.double_click": opMouse,
    "mouse.right_click": opMouse,
    "mouse.drag": opMouse,
    "mouse.scroll": opMouse,

    "key.press": opKeyPress,
    "key.type": opKeyType,

    "edit.copy": opEditCombo,
    "edit.paste": opEditCombo,
    "edit.cut": opEditCombo,
    "edit.undo": opEditCombo,
    "edit.redo": opEditCombo,
    "edit.select_all": opEditCombo,

    "clipboard.get": opClipboardGet,
    "clipboard.set": opClipboardSet,

    "volume.set": opVolumeSet,
    "volume.mute": opVolumeMute,
    "volume.get": opVolumeGet,

    "media.play_pause": opMedia,
    "media.next": opMedia,
    "media.prev": opMedia,

    "url.open": opUrlOpen,
    "file.open": opFileOpen,
    "file.find": opFileFind,
    "file.copy": opFileCopy,
    "tab.new": opEditCombo,
    "tab.close": opEditCombo,
    "tab.activate": opTabActivate,

    "wait": opWait,
    "wait_for": opWaitFor,
]

let workQueue = DispatchQueue(label: "cua-helper.work")

func handleLine(_ line: String) {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return }
    let t0 = nowMs()
    guard let data = trimmed.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        emit(["id": NSNull(), "ok": false, "error": "bad_args: invalid JSON line", "ms": 0])
        return
    }
    let id: Any = obj["id"] ?? NSNull()
    func fail(_ text: String) {
        emit(["id": id, "ok": false, "error": text, "ms": round2(nowMs() - t0)])
    }
    guard let op = obj["op"] as? String, !op.isEmpty else { return fail("bad_args: missing op") }
    guard let h = handlers[op] else { return fail("unknown_op: \(op)") }
    var dry = envDryRun
    if let d = obj["dry"] as? Bool, d { dry = true }
    let ctx = Ctx(op: op, args: obj, dry: dry)
    do {
        let result = try h(ctx)
        emit(["id": id, "ok": true, "result": result, "ms": round2(nowMs() - t0)])
    } catch let e as CuaError {
        fail(e.text)
    } catch {
        fail("internal: \(error)")
    }
}

// 进程启动
setvbuf(stdout, nil, _IOLBF, 0)
// 关掉 App Nap / 定时器合并：后台常驻进程否则会被节流，主线程派发能拖到 150ms+
let napActivity = ProcessInfo.processInfo.beginActivity(
    options: [.userInitiated, .latencyCritical, .idleSystemSleepDisabled],
    reason: "cua-helper serves latency-critical voice commands")
configureAXTimeout(0.25)
workQueue.sync {
    loadAppCatalog()
    // 预热 TCC 查询（首次调用约 20ms）
    _ = canPostEvents()
}
if envDryRun { logErr("global dry-run enabled (CUA_DRY_RUN)") }

let reader = Thread {
    while let line = readLine(strippingNewline: true) {
        workQueue.async { handleLine(line) }
    }
    // stdin 关闭：处理完队列里剩下的请求后退出
    workQueue.async { exit(0) }
}
reader.name = "cua-helper.stdin"

// ready 放到主线程事件循环真正转起来之后再发：NSApplication 完成启动前主线程派发会卡 100ms+，
// 这样第一条要用主线程的请求（音量 / 媒体键）不会吃到启动尾巴；顺手在主线程预热 AppleScript。
DispatchQueue.main.async {
    warmAppleScript()
    workQueue.async {
        emit(["ready": true, "version": "1"])
        reader.start()
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
app.run()
