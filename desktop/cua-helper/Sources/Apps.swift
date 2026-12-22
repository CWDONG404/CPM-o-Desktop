// 应用目录与应用级操作：app.list / app.open / app.activate / app.hide / app.quit / app.running。
// 目录在启动时扫一遍并缓存；名字解析顺序：精确（显示名 / 本地化名 / bundle 名 / bundle id）→ 忽略大小写 → 包含。
import AppKit
import Foundation

struct AppEntry {
    let name: String        // 本地化显示名（FileManager.displayName）
    let bundleId: String
    let path: String
    let aliases: [String]   // 参与匹配的全部名字（含中英文名、文件名、bundle 名）

    var json: [String: Any] { ["name": name, "bundle_id": bundleId, "path": path] }
}

/// 启动时填充；只在串行工作队列上读写。
var appCatalog: [AppEntry] = []

let browserAliases: Set<String> = ["浏览器", "browser", "默认浏览器", "web browser", "default browser", "网页浏览器"]

private let appSearchDirs: [String] = [
    "/Applications",
    "/System/Applications",
    "/System/Applications/Utilities",
    (NSHomeDirectory() as NSString).appendingPathComponent("Applications"),
]

/// 不在上述目录、但用户常叫得出名字的系统 app。
private let extraAppPaths: [String] = [
    "/System/Library/CoreServices/Finder.app",
]

/// 读 lproj 里中文 InfoPlist.strings / InfoPlist.loctable 的显示名（系统语言是英文时也能认「微信」「访达」）。
private func chineseNames(bundlePath: String) -> [String] {
    var names: [String] = []
    let res = (bundlePath as NSString).appendingPathComponent("Contents/Resources")
    for lproj in ["zh-Hans.lproj", "zh_CN.lproj", "zh-Hant.lproj", "zh_TW.lproj", "zh_HK.lproj"] {
        let p = (res as NSString).appendingPathComponent(lproj + "/InfoPlist.strings")
        if let d = NSDictionary(contentsOfFile: p) {
            for key in ["CFBundleDisplayName", "CFBundleName"] {
                if let s = d[key] as? String, !s.isEmpty { names.append(s) }
            }
        }
    }
    let loctable = (res as NSString).appendingPathComponent("InfoPlist.loctable")
    if let d = NSDictionary(contentsOfFile: loctable) {
        for loc in ["zh_CN", "zh-Hans", "zh_TW", "zh-Hant", "zh_HK"] {
            if let sub = d[loc] as? [String: Any] {
                for key in ["CFBundleDisplayName", "CFBundleName"] {
                    if let s = sub[key] as? String, !s.isEmpty { names.append(s) }
                }
            }
        }
    }
    return names
}

func makeAppEntry(path: String) -> AppEntry? {
    let fm = FileManager.default
    guard fm.fileExists(atPath: path) else { return nil }
    let display = fm.displayName(atPath: path).replacingOccurrences(of: ".app", with: "")
    let fileName = ((path as NSString).lastPathComponent as NSString).deletingPathExtension
    var bundleId = ""
    var aliases: [String] = [display, fileName]
    if let info = NSDictionary(contentsOfFile: (path as NSString).appendingPathComponent("Contents/Info.plist")) {
        bundleId = info["CFBundleIdentifier"] as? String ?? ""
        for key in ["CFBundleDisplayName", "CFBundleName"] {
            if let s = info[key] as? String, !s.isEmpty { aliases.append(s) }
        }
    }
    aliases.append(contentsOf: chineseNames(bundlePath: path))
    var seen = Set<String>()
    aliases = aliases.filter { !$0.isEmpty && seen.insert($0).inserted }
    return AppEntry(name: display, bundleId: bundleId, path: path, aliases: aliases)
}

func loadAppCatalog() {
    let t0 = nowMs()
    let fm = FileManager.default
    var seenPaths = Set<String>()
    var out: [AppEntry] = []
    func add(_ path: String) {
        let std = (path as NSString).standardizingPath
        guard seenPaths.insert(std).inserted, let e = makeAppEntry(path: std) else { return }
        out.append(e)
    }
    for dir in appSearchDirs {
        guard let items = try? fm.contentsOfDirectory(atPath: dir) else { continue }
        for item in items where !item.hasPrefix(".") {
            let p = (dir as NSString).appendingPathComponent(item)
            if item.hasSuffix(".app") {
                add(p)
            } else {
                // 再下钻一层（如 /Applications/Microsoft Office/xxx.app、/Applications/Utilities）
                var isDir: ObjCBool = false
                if fm.fileExists(atPath: p, isDirectory: &isDir), isDir.boolValue,
                   let sub = try? fm.contentsOfDirectory(atPath: p) {
                    for s in sub where s.hasSuffix(".app") { add((p as NSString).appendingPathComponent(s)) }
                }
            }
        }
    }
    for p in extraAppPaths { add(p) }
    out.sort { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    appCatalog = out
    logErr("app catalog: \(out.count) apps in \(Int(nowMs() - t0)) ms")
}

func defaultBrowserEntry() -> AppEntry? {
    guard let url = NSWorkspace.shared.urlForApplication(toOpen: URL(string: "https://example.com")!) else { return nil }
    let path = (url.path as NSString).standardizingPath
    return appCatalog.first(where: { $0.path == path }) ?? makeAppEntry(path: path)
}

/// 编辑距离（建议列表用）。
private func levenshtein(_ a: [Character], _ b: [Character]) -> Int {
    if a.isEmpty { return b.count }
    if b.isEmpty { return a.count }
    var prev = Array(0...b.count)
    var cur = [Int](repeating: 0, count: b.count + 1)
    for i in 1...a.count {
        cur[0] = i
        for j in 1...b.count {
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] == b[j - 1] ? 0 : 1))
        }
        swap(&prev, &cur)
    }
    return prev[b.count]
}

func appSuggestions(_ query: String, limit: Int = 5) -> [String] {
    let q = Array(query.lowercased())
    var scored: [(String, Double)] = []
    for e in appCatalog {
        var best = Double.greatestFiniteMagnitude
        for a in e.aliases {
            let al = a.lowercased()
            var d = Double(levenshtein(q, Array(al))) / Double(max(q.count, al.count, 1))
            if al.contains(query.lowercased()) || query.lowercased().contains(al) { d -= 0.5 }
            best = min(best, d)
        }
        scored.append((e.name, best))
    }
    scored.sort { $0.1 < $1.1 }
    return Array(scored.prefix(limit).map { $0.0 })
}

/// 名字 / bundle id → 目录项。
func resolveApp(_ rawQuery: String) -> AppEntry? {
    let query = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !query.isEmpty else { return nil }
    if browserAliases.contains(query.lowercased()) { return defaultBrowserEntry() }
    // 1. 精确
    if let e = appCatalog.first(where: { $0.bundleId == query || $0.aliases.contains(query) }) { return e }
    // 2. 忽略大小写（含去掉 .app 后缀）
    var ql = query.lowercased()
    if ql.hasSuffix(".app") { ql = String(ql.dropLast(4)) }
    if let e = appCatalog.first(where: { $0.bundleId.lowercased() == ql || $0.aliases.contains(where: { $0.lowercased() == ql }) }) { return e }
    // 3. 包含：取名字最短的那个（「chrome」→ Google Chrome 而不是 Chrome Remote Desktop）
    let hits = appCatalog.filter { $0.aliases.contains(where: { $0.lowercased().contains(ql) }) }
    if let e = hits.min(by: { $0.name.count < $1.name.count }) { return e }
    // 4. 正在运行但不在扫描目录里的 app
    for app in NSWorkspace.shared.runningApplications where app.activationPolicy == .regular {
        let n = app.localizedName?.lowercased() ?? ""
        if n == ql || app.bundleIdentifier?.lowercased() == ql, let url = app.bundleURL, let e = makeAppEntry(path: url.path) {
            return e
        }
    }
    return nil
}

func resolveAppOrThrow(_ query: String) throws -> AppEntry {
    if let e = resolveApp(query) { return e }
    let sug = appSuggestions(query)
    throw CuaError("app_not_found", "\(query)" + (sug.isEmpty ? "" : " (did you mean: \(sug.joined(separator: ", "))?)"))
}

/// 找到与目录项对应的运行中进程。
func runningApp(for entry: AppEntry) -> NSRunningApplication? {
    let apps = NSWorkspace.shared.runningApplications
    if !entry.bundleId.isEmpty, let a = apps.first(where: { $0.bundleIdentifier == entry.bundleId }) { return a }
    return apps.first(where: { $0.bundleURL?.path == entry.path })
}

/// 按名字找运行中的 app：先走目录解析，再直接比对运行中进程的名字。
func findRunningApp(_ query: String) -> NSRunningApplication? {
    let ql = query.trimmingCharacters(in: .whitespaces).lowercased()
    let apps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }
    if let a = apps.first(where: { ($0.localizedName?.lowercased() ?? "") == ql || ($0.bundleIdentifier?.lowercased() ?? "") == ql }) {
        return a
    }
    if let e = resolveApp(query), let a = runningApp(for: e) { return a }
    return apps.first(where: { ($0.localizedName?.lowercased() ?? "").contains(ql) })
}

func frontmostApp() -> NSRunningApplication? {
    NSWorkspace.shared.frontmostApplication
}

func runningAppJSON(_ a: NSRunningApplication) -> [String: Any] {
    [
        "name": a.localizedName ?? "",
        "bundle_id": a.bundleIdentifier ?? "",
        "pid": Int(a.processIdentifier),
        "active": a.isActive,
        "hidden": a.isHidden,
    ]
}

func activate(_ app: NSRunningApplication) {
    if #available(macOS 14.0, *) {
        _ = app.activate(from: NSRunningApplication.current, options: [.activateAllWindows])
        if !app.isActive { _ = app.activate(options: [.activateAllWindows]) }
    } else {
        _ = app.activate(options: [.activateAllWindows, .activateIgnoringOtherApps])
    }
}

// MARK: - handlers

func opAppList(_ ctx: Ctx) throws -> Any {
    if try ctx.bool("refresh", false) { loadAppCatalog() }
    return appCatalog.map { $0.json }
}

func opAppRunning(_ ctx: Ctx) throws -> Any {
    NSWorkspace.shared.runningApplications
        .filter { $0.activationPolicy == .regular }
        .map { runningAppJSON($0) }
}

func opAppOpen(_ ctx: Ctx) throws -> Any {
    let entry: AppEntry
    if let bid = try ctx.str("bundle_id"), !bid.isEmpty {
        if let e = appCatalog.first(where: { $0.bundleId == bid }) {
            entry = e
        } else if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bid), let e = makeAppEntry(path: url.path) {
            entry = e
        } else {
            throw CuaError("app_not_found", bid)
        }
    } else {
        entry = try resolveAppOrThrow(try ctx.reqStr("name"))
    }
    let wasRunning = runningApp(for: entry) != nil
    if ctx.dry {
        return ctx.dryResult(["resolved": entry.json, "running": wasRunning, "action": wasRunning ? "activate" : "launch"])
    }
    let cfg = NSWorkspace.OpenConfiguration()
    cfg.activates = true
    let sem = DispatchSemaphore(value: 0)
    var launched: NSRunningApplication?
    var launchError: Error?
    NSWorkspace.shared.openApplication(at: URL(fileURLWithPath: entry.path), configuration: cfg) { app, err in
        launched = app
        launchError = err
        sem.signal()
    }
    if sem.wait(timeout: .now() + 4) == .timedOut {
        return ["resolved": entry.json, "was_running": wasRunning, "pending": true]
    }
    if let err = launchError { throw CuaError("open_failed", err.localizedDescription) }
    var out: [String: Any] = ["resolved": entry.json, "was_running": wasRunning]
    if let a = launched { out["pid"] = Int(a.processIdentifier) }
    return out
}

func opAppActivate(_ ctx: Ctx) throws -> Any {
    let name = try ctx.reqStr("name")
    if let app = findRunningApp(name) {
        if ctx.dry { return ctx.dryResult(["app": runningAppJSON(app), "action": "activate"]) }
        if app.isHidden { app.unhide() }
        activate(app)
        return ["app": runningAppJSON(app)]
    }
    // 没在跑就当 app.open
    return try opAppOpen(Ctx(op: ctx.op, args: ["name": name], dry: ctx.dry))
}

func opAppHide(_ ctx: Ctx) throws -> Any {
    let app: NSRunningApplication
    if let name = try ctx.str("name"), !name.isEmpty {
        guard let a = findRunningApp(name) else { throw CuaError("app_not_running", name) }
        app = a
    } else {
        guard let a = frontmostApp() else { throw CuaError("no_frontmost_app", "no frontmost application") }
        app = a
    }
    if ctx.dry { return ctx.dryResult(["app": runningAppJSON(app), "action": "hide"]) }
    return ["app": runningAppJSON(app), "hidden": app.hide()]
}

func opAppQuit(_ ctx: Ctx) throws -> Any {
    let name = try ctx.reqStr("name")
    let force = try ctx.bool("force", false)
    guard let app = findRunningApp(name) else { throw CuaError("app_not_running", name) }
    if ctx.dry { return ctx.dryResult(["app": runningAppJSON(app), "action": force ? "force_quit" : "quit"]) }
    let ok = force ? app.forceTerminate() : app.terminate()
    return ["app": runningAppJSON(app), "requested": ok]
}
