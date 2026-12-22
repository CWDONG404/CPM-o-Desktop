// 系统级操作：permissions / volume / clipboard / url.open / wait / wait_for。
import AppKit
import ApplicationServices
import AVFoundation
import CoreGraphics
import Foundation

// MARK: - 权限

/// 麦克风是否已授权（AVCaptureDevice 对 .audio 的 TCC 状态；不触发弹窗）。
private func microphoneAuthorized() -> Bool {
    AVCaptureDevice.authorizationStatus(for: .audio) == .authorized
}

/// 当前五项系统权限状态（键名与 packages/protocol/src/cua.ts 的 CuaPermissionStatus 一一对应）：
///   accessibility / screen_recording / post_events / input_monitoring / microphone
func permissionsJSON() -> [String: Any] {
    var o: [String: Any] = [:]
    o["accessibility"] = AXIsProcessTrusted()
    o["screen_recording"] = screenCaptureAllowed()
    o["post_events"] = preflightPostEvents()
    o["input_monitoring"] = CGPreflightListenEventAccess()
    o["microphone"] = microphoneAuthorized()
    return o
}

func opPermissions(_ ctx: Ctx) throws -> Any { permissionsJSON() }

/// 请求全部系统权限：每项未授权时让系统弹窗 / 把本进程登记进对应「隐私与安全性」列表，
/// 麦克风授权框是异步的，用信号量最多等 1.5s 拿结果（超时或用户还没点就返回当前已知状态）。
/// 请求后返回与 permissionsJSON() 同形状的最新状态。
func opPermissionsRequest(_ ctx: Ctx) throws -> Any {
    if ctx.dry { return ctx.dryResult(["action": "AXIsProcessTrustedWithOptions(prompt)"].merging(permissionsJSON()) { a, _ in a }) }
    // 辅助功能
    let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
    _ = AXIsProcessTrustedWithOptions([key: true] as CFDictionary)
    // 屏幕录制：没授权时让系统把本应用登记进「屏幕录制」列表并弹提示
    if !screenCaptureAllowed() { _ = CGRequestScreenCaptureAccess() }
    // 输入监控（监听全局键鼠事件）与事件注入（合成键鼠事件）
    if !CGPreflightListenEventAccess() { _ = CGRequestListenEventAccess() }
    if !preflightPostEvents() {
        _ = CGRequestPostEventAccess()
        resetPostEventsCache()
    }
    // 麦克风：只有「还没决定」才会弹授权框
    if AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined {
        let sem = DispatchSemaphore(value: 0)
        AVCaptureDevice.requestAccess(for: .audio) { _ in sem.signal() }
        _ = sem.wait(timeout: .now() + 1.5)
    }
    return permissionsJSON()
}

/// permissions.open 的 pane → 系统设置「隐私与安全性」面板标识（macOS 13+ 用 x-apple.systempreferences 深链）。
/// 接受协议里的通用名（CUA_SETTINGS_PANES 的键）或直接给 `Privacy_*` 标识。
private let settingsPanes: [String: String] = [
    "accessibility": "Privacy_Accessibility",
    "screen_recording": "Privacy_ScreenCapture",
    "post_events": "Privacy_Accessibility",
    "input_monitoring": "Privacy_ListenEvent",
    "microphone": "Privacy_Microphone",
    "automation": "Privacy_Automation",
    "apple_events": "Privacy_Automation",
]

/// 打开系统设置对应隐私面板（不弹权限请求，只导航）。参数：pane。
func opPermissionsOpen(_ ctx: Ctx) throws -> Any {
    let raw = (try ctx.str("pane"))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !raw.isEmpty else { throw badArgs("missing pane") }
    let anchor: String
    if raw.hasPrefix("Privacy_") {
        anchor = raw
    } else if let a = settingsPanes[raw.lowercased()] {
        anchor = a
    } else {
        throw badArgs("unknown pane: \(raw)")
    }
    let link = "x-apple.systempreferences:com.apple.preference.security?\(anchor)"
    if ctx.dry { return ctx.dryResult(["pane": raw, "anchor": anchor, "url": link]) }
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    p.arguments = [link]
    do {
        try p.run()
    } catch {
        throw CuaError("open_failed", "cannot run /usr/bin/open: \(error)")
    }
    p.waitUntilExit()
    guard p.terminationStatus == 0 else {
        throw CuaError("open_failed", "open exited \(p.terminationStatus) for \(link)")
    }
    return ["opened": true, "pane": raw, "anchor": anchor, "url": link]
}

// MARK: - 音量（进程内 NSAppleScript，编译一次后缓存）

private var scriptCache: [String: NSAppleScript] = [:]

/// 在主线程执行 AppleScript 源码（NSAppleScript 非线程安全）。
func runAppleScript(_ source: String) throws -> NSAppleEventDescriptor {
    var result: NSAppleEventDescriptor?
    var errInfo: NSDictionary?
    DispatchQueue.main.sync {
        let script: NSAppleScript
        if let s = scriptCache[source] {
            script = s
        } else {
            guard let s = NSAppleScript(source: source) else { return }
            var compileErr: NSDictionary?
            s.compileAndReturnError(&compileErr)
            if let e = compileErr { errInfo = e; return }
            scriptCache[source] = s
            script = s
        }
        result = script.executeAndReturnError(&errInfo)
    }
    if let e = errInfo { throw CuaError("applescript_failed", (e[NSAppleScript.errorMessage] as? String) ?? "\(e)") }
    guard let r = result else { throw CuaError("applescript_failed", "no result") }
    return r
}

/// 音量脚本：一份编译好的脚本带两个 handler，按参数调用（不必为每个音量值重新编译）。
private let volumeScriptSource = """
on cuasetvolume(n)
    set volume output volume n
end cuasetvolume
on cuagetvolume()
    set s to (get volume settings)
    return {output volume of s, output muted of s}
end cuagetvolume
"""

// OpenScripting 常量（Carbon 头文件没桥接进来，按四字符码自己写）
private let kASAppleScriptSuiteCode: AEEventClass = 0x6173_6372 // 'ascr'
private let kASSubroutineEventCode: AEEventID = 0x7073_6272     // 'psbr'
private let keyASSubroutineNameCode: AEKeyword = 0x736E_616D    // 'snam'

/// 构造"调用脚本 handler"的 Apple event（handler 名须小写）。
private func handlerEvent(_ handler: String, _ params: [NSAppleEventDescriptor]) -> NSAppleEventDescriptor {
    let event = NSAppleEventDescriptor.appleEvent(
        withEventClass: kASAppleScriptSuiteCode, eventID: kASSubroutineEventCode,
        targetDescriptor: NSAppleEventDescriptor.currentProcess(),
        returnID: AEReturnID(kAutoGenerateReturnID), transactionID: AETransactionID(kAnyTransactionID))
    event.setDescriptor(NSAppleEventDescriptor(string: handler.lowercased()), forKeyword: keyASSubroutineNameCode)
    let list = NSAppleEventDescriptor.list()
    for (i, p) in params.enumerated() { list.insert(p, at: i + 1) }
    event.setParam(list, forKeyword: AEKeyword(keyDirectObject))
    return event
}

/// 在主线程调用已编译脚本里的 handler。
func callAppleScriptHandler(_ source: String, _ handler: String, _ params: [NSAppleEventDescriptor]) throws -> NSAppleEventDescriptor {
    var result: NSAppleEventDescriptor?
    var errInfo: NSDictionary?
    DispatchQueue.main.sync {
        let script: NSAppleScript
        if let s = scriptCache[source] {
            script = s
        } else {
            guard let s = NSAppleScript(source: source) else { return }
            var compileErr: NSDictionary?
            s.compileAndReturnError(&compileErr)
            if let e = compileErr { errInfo = e; return }
            scriptCache[source] = s
            script = s
        }
        result = script.executeAppleEvent(handlerEvent(handler, params), error: &errInfo)
    }
    if let e = errInfo { throw CuaError("applescript_failed", (e[NSAppleScript.errorMessage] as? String) ?? "\(e)") }
    guard let r = result else { throw CuaError("applescript_failed", "no result") }
    return r
}

/// 预热 OSA 组件 + StandardAdditions（首次执行约 130–170ms）：启动后在主线程编译音量脚本并执行一次只读的
/// 取音量 handler，再预编译静音脚本，之后 volume.* 首调也是毫秒级。须在主线程调用。
func warmAppleScript() {
    let t0 = nowMs()
    for src in [volumeScriptSource, "set volume output muted true", "set volume output muted false"] where scriptCache[src] == nil {
        if let s = NSAppleScript(source: src) {
            var err: NSDictionary?
            if s.compileAndReturnError(&err) { scriptCache[src] = s }
        }
    }
    if let s = scriptCache[volumeScriptSource] {
        var err: NSDictionary?
        _ = s.executeAppleEvent(handlerEvent("cuagetvolume", []), error: &err)
        if let e = err { logErr("applescript warm-up error: \(e)") }
    }
    logErr("applescript warm-up \(Int(nowMs() - t0)) ms")
}

func opVolumeSet(_ ctx: Ctx) throws -> Any {
    let amount = try ctx.reqNum("amount")
    guard amount >= 0, amount <= 100 else { throw badArgs("amount must be 0-100") }
    let n = Int(amount.rounded())
    let src = "set volume output volume \(n)"
    if ctx.dry { return ctx.dryResult(["amount": n, "script": src]) }
    let t0 = nowMs()
    _ = try callAppleScriptHandler(volumeScriptSource, "cuasetvolume", [NSAppleEventDescriptor(int32: Int32(n))])
    return ["amount": n, "script_ms": round2(nowMs() - t0)]
}

func opVolumeMute(_ ctx: Ctx) throws -> Any {
    let on = try ctx.bool("on", true)
    let src = "set volume output muted \(on)"
    if ctx.dry { return ctx.dryResult(["on": on, "script": src]) }
    let t0 = nowMs()
    _ = try runAppleScript(src)
    return ["muted": on, "script_ms": round2(nowMs() - t0)]
}

func opVolumeGet(_ ctx: Ctx) throws -> Any {
    let r = try callAppleScriptHandler(volumeScriptSource, "cuagetvolume", [])
    var out: [String: Any] = [:]
    if r.numberOfItems >= 2 {
        out["volume"] = Int(r.atIndex(1)?.int32Value ?? 0)
        out["muted"] = r.atIndex(2)?.booleanValue ?? false
    }
    return out
}

// MARK: - 剪贴板

func opClipboardGet(_ ctx: Ctx) throws -> Any {
    let s = NSPasteboard.general.string(forType: .string)
    return ["text": s.map { $0 as Any } ?? NSNull()]
}

func opClipboardSet(_ ctx: Ctx) throws -> Any {
    guard let text = try ctx.str("text") else { throw badArgs("missing text") }
    if ctx.dry { return ctx.dryResult(["chars": text.count]) }
    let pb = NSPasteboard.general
    pb.clearContents()
    let ok = pb.setString(text, forType: .string)
    return ["chars": text.count, "ok": ok]
}

// MARK: - URL

func normalizeURL(_ raw: String) throws -> URL {
    var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !s.isEmpty else { throw badArgs("missing url") }
    if !s.contains("://") && !s.hasPrefix("mailto:") && !s.hasPrefix("tel:") {
        s = "https://" + s
    }
    guard let u = URL(string: s) ?? URL(string: s.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? ""),
          u.scheme != nil else { throw badArgs("invalid url: \(raw)") }
    return u
}

func opUrlOpen(_ ctx: Ctx) throws -> Any {
    let url = try normalizeURL(try ctx.reqStr("url"))
    var out: [String: Any] = ["url": url.absoluteString]
    if let app = NSWorkspace.shared.urlForApplication(toOpen: url) { out["handler"] = app.path }
    if ctx.dry { return ctx.dryResult(out) }
    out["opened"] = NSWorkspace.shared.open(url)
    return out
}

// MARK: - 等待

func opWait(_ ctx: Ctx) throws -> Any {
    let ms = try ctx.reqNum("ms")
    guard ms >= 0, ms <= 60_000 else { throw badArgs("ms must be 0-60000") }
    // 纯等待没有副作用，dry 也真等（测试超时依赖它）
    sleepMs(ms)
    return ["waited_ms": ms]
}

func opWaitFor(_ ctx: Ctx) throws -> Any {
    let text = try ctx.reqStr("text")
    let timeout = max(0, min(try ctx.num("timeout_ms") ?? 3000, 60_000))
    // 文本是 app 名 → 等它成为前台；否则在前台窗口里找文字
    let appEntry = resolveAppExactish(text)
    let mode = appEntry != nil ? "app_active" : "text"
    if mode == "text" && !AXIsProcessTrusted() {
        if ctx.dry { return ctx.dryResult(["text": text, "mode": mode, "timeout_ms": timeout], requires: ["accessibility"]) }
        try requireAX()
    }
    let t0 = nowMs()
    while true {
        if let e = appEntry {
            if let f = frontmostApp(), (f.bundleIdentifier == e.bundleId && !e.bundleId.isEmpty) || f.bundleURL?.path == e.path {
                return ["found": true, "waited_ms": round2(nowMs() - t0), "mode": mode, "app": runningAppJSON(f)]
            }
        } else if let hit = quickFindText(text) {
            return ["found": true, "waited_ms": round2(nowMs() - t0), "mode": mode, "match": hit.json]
        }
        if nowMs() - t0 >= timeout { break }
        sleepMs(min(100, max(0, timeout - (nowMs() - t0))))
    }
    return ["found": false, "waited_ms": round2(nowMs() - t0), "mode": mode]
}

/// wait_for 用的 app 名判定：只认精确 / 忽略大小写命中（不做包含匹配，免得普通文字被当成 app 名）。
func resolveAppExactish(_ q: String) -> AppEntry? {
    let ql = q.trimmingCharacters(in: .whitespaces).lowercased()
    if browserAliases.contains(ql) { return defaultBrowserEntry() }
    return appCatalog.first(where: { $0.bundleId.lowercased() == ql || $0.aliases.contains(where: { $0.lowercased() == ql }) })
}
