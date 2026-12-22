// 辅助功能（AX）相关：observe / find / ui.* / window.* / ui.menu / wait_for 的界面文字检索。
// observe 广度优先遍历前台 app 的焦点窗口，每个节点一次 AXUIElementCopyMultipleAttributeValues 取齐属性；
// 只保留可操作 / 有意义的元素，按出现顺序编号 e1..eN；id→AXUIElement 映射保留到下一次 observe。
import AppKit
import ApplicationServices
import Foundation

struct ElementInfo {
    let id: String
    let role: String
    let subrole: String
    let title: String
    let value: String?
    let desc: String
    let frame: CGRect

    var json: [String: Any] {
        var o: [String: Any] = ["id": id, "role": role, "title": title, "frame": rectJSON(frame)]
        if let v = value { o["value"] = v }
        return o
    }
}

/// 最近一次 observe 的快照（只在串行工作队列上访问）。
var elementMap: [String: AXUIElement] = [:]
var snapshot: [ElementInfo] = []
var snapshotMeta: [String: Any] = [:]
var hasSnapshot = false

func rectJSON(_ r: CGRect) -> [Int] {
    [Int(r.origin.x.rounded()), Int(r.origin.y.rounded()), Int(r.size.width.rounded()), Int(r.size.height.rounded())]
}

func truncate(_ s: String, _ n: Int) -> String {
    if s.count <= n { return s }
    return String(s.prefix(n)) + "…"
}

/// 全局 AX 消息超时（对 system-wide 元素设置即全局生效）。
func configureAXTimeout(_ seconds: Float) {
    AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), seconds)
}

// MARK: - AX 属性读写小工具

func axAttr(_ el: AXUIElement, _ name: String) -> CFTypeRef? {
    var v: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(el, name as CFString, &v)
    return err == .success ? v : nil
}

func axString(_ el: AXUIElement, _ name: String) -> String? {
    guard let v = axAttr(el, name) else { return nil }
    return stringify(v)
}

func axElement(_ el: AXUIElement, _ name: String) -> AXUIElement? {
    guard let v = axAttr(el, name), CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
    return (v as! AXUIElement)
}

func axElements(_ el: AXUIElement, _ name: String) -> [AXUIElement] {
    guard let v = axAttr(el, name), CFGetTypeID(v) == CFArrayGetTypeID() else { return [] }
    return (v as! [AnyObject]).compactMap { o in
        CFGetTypeID(o) == AXUIElementGetTypeID() ? (o as! AXUIElement) : nil
    }
}

func axSet(_ el: AXUIElement, _ name: String, _ value: CFTypeRef) -> AXError {
    AXUIElementSetAttributeValue(el, name as CFString, value)
}

func axPerform(_ el: AXUIElement, _ action: String) -> AXError {
    AXUIElementPerformAction(el, action as CFString)
}

func axFrame(_ el: AXUIElement) -> CGRect? {
    guard let p = axAttr(el, kAXPositionAttribute as String), let s = axAttr(el, kAXSizeAttribute as String) else { return nil }
    return frameFrom(p, s)
}

func frameFrom(_ p: CFTypeRef?, _ s: CFTypeRef?) -> CGRect? {
    guard let p = p, let s = s, CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID() else { return nil }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    guard AXValueGetValue(p as! AXValue, .cgPoint, &pt), AXValueGetValue(s as! AXValue, .cgSize, &sz) else { return nil }
    return CGRect(origin: pt, size: sz)
}

/// AX 属性值 → 字符串（字符串 / 数字 / 布尔 / 属性串）；其余返回 nil。
func stringify(_ v: CFTypeRef) -> String? {
    let t = CFGetTypeID(v)
    if t == CFStringGetTypeID() { return (v as! String) }
    if t == CFBooleanGetTypeID() { return CFBooleanGetValue((v as! CFBoolean)) ? "1" : "0" }
    if t == CFNumberGetTypeID() { return (v as! NSNumber).stringValue }
    if t == CFAttributedStringGetTypeID() { return (v as! NSAttributedString).string }
    return nil
}

func axErrorText(_ e: AXError) -> String {
    switch e {
    case .success: return "success"
    case .apiDisabled: return "api_disabled"
    case .actionUnsupported: return "action_unsupported"
    case .attributeUnsupported: return "attribute_unsupported"
    case .cannotComplete: return "cannot_complete"
    case .illegalArgument: return "illegal_argument"
    case .invalidUIElement: return "invalid_element"
    case .notImplemented: return "not_implemented"
    case .noValue: return "no_value"
    default: return "ax_error_\(e.rawValue)"
    }
}

// MARK: - 前台 app / 窗口

func frontAppElement() throws -> (NSRunningApplication, AXUIElement) {
    guard let app = frontmostApp() else { throw CuaError("no_frontmost_app", "no frontmost application") }
    return (app, AXUIElementCreateApplication(app.processIdentifier))
}

/// 焦点窗口 → 主窗口 → 第一个窗口。
func focusedWindow(_ appEl: AXUIElement) -> AXUIElement? {
    if let w = axElement(appEl, kAXFocusedWindowAttribute as String) { return w }
    if let w = axElement(appEl, kAXMainWindowAttribute as String) { return w }
    return axElements(appEl, kAXWindowsAttribute as String).first
}

func requireWindow() throws -> (NSRunningApplication, AXUIElement, AXUIElement) {
    let (app, appEl) = try frontAppElement()
    guard let w = focusedWindow(appEl) else {
        throw CuaError("no_window", "frontmost app \(app.localizedName ?? "?") has no window")
    }
    return (app, appEl, w)
}

func windowJSON(_ w: AXUIElement) -> [String: Any] {
    var o: [String: Any] = ["id": "w1", "title": axString(w, kAXTitleAttribute as String) ?? ""]
    if let f = axFrame(w) { o["frame"] = rectJSON(f) } else { o["frame"] = NSNull() }
    return o
}

// MARK: - observe

/// 一次 IPC 取齐的属性（顺序与下面下标对应）。
private let observeAttrs: [String] = [
    kAXRoleAttribute as String,          // 0
    kAXSubroleAttribute as String,       // 1
    kAXTitleAttribute as String,         // 2
    kAXValueAttribute as String,         // 3
    kAXDescriptionAttribute as String,   // 4
    kAXPositionAttribute as String,      // 5
    kAXSizeAttribute as String,          // 6
    kAXChildrenAttribute as String,      // 7
    "AXPlaceholderValue",                // 8
    kAXHelpAttribute as String,          // 9
]

/// 无论有没有文字都保留的可操作角色。
private let actionableRoles: Set<String> = [
    "AXButton", "AXTextField", "AXTextArea", "AXLink", "AXCheckBox", "AXRadioButton",
    "AXMenuButton", "AXPopUpButton", "AXComboBox", "AXSlider", "AXDisclosureTriangle",
    "AXIncrementor", "AXSearchField", "AXSecureTextField", "AXColorWell", "AXDateField",
]
/// 有文字才保留的角色。
private let textualRoles: Set<String> = ["AXRow", "AXCell", "AXStaticText", "AXMenuItem", "AXTab", "AXImage", "AXHeading"]
/// 只取可见行的大容器（避免上万行表格拖慢遍历）。
private let visibleRowRoles: Set<String> = ["AXTable", "AXOutline"]
/// 单节点子元素上限。
private let maxChildrenPerNode = 300

struct ObserveResult {
    var elements: [ElementInfo] = []
    var map: [String: AXUIElement] = [:]
    var truncated = false
    var visited = 0
}

/// 广度优先遍历 root。budgetMs 到时 / 数量到上限返回部分结果并置 truncated。
func walkTree(root: AXUIElement, maxElements: Int, maxDepth: Int, budgetMs: Double, idPrefix: String = "e",
              stopWhen: ((ElementInfo) -> Bool)? = nil) -> ObserveResult {
    let t0 = nowMs()
    var res = ObserveResult()
    var queue: [(AXUIElement, Int)] = [(root, 0)]
    var head = 0
    let attrNames = observeAttrs as CFArray
    while head < queue.count {
        if res.elements.count >= maxElements || nowMs() - t0 > budgetMs {
            res.truncated = true
            break
        }
        let (el, depth) = queue[head]
        head += 1
        res.visited += 1
        var valuesRef: CFArray?
        let err = AXUIElementCopyMultipleAttributeValues(el, attrNames, AXCopyMultipleAttributeOptions(rawValue: 0), &valuesRef)
        guard err == .success, let values = valuesRef as? [AnyObject], values.count == observeAttrs.count else { continue }
        func s(_ i: Int) -> String {
            let v = values[i]
            if CFGetTypeID(v) == AXValueGetTypeID() { return "" } // 错误占位
            return stringify(v) ?? ""
        }
        let role = s(0)
        let subrole = s(1)
        let title = s(2)
        let rawValue = s(3)
        let desc = s(4)
        let placeholder = s(8)
        let help = s(9)
        let frame = frameFrom(values[5], values[6])

        // 子节点入队
        if depth < maxDepth {
            var kids: [AXUIElement] = []
            if visibleRowRoles.contains(role) {
                kids = axElements(el, "AXVisibleRows")
                // 表头等非行子元素也带上
                if kids.isEmpty { kids = childArray(values[7]) }
            } else {
                kids = childArray(values[7])
            }
            for k in kids.prefix(maxChildrenPerNode) { queue.append((k, depth + 1)) }
        }
        if el === root || depth == 0 { continue }

        let shownTitle = !title.isEmpty ? title : (!desc.isEmpty ? desc : (!placeholder.isEmpty ? placeholder : help))
        let keep: Bool
        if actionableRoles.contains(role) || actionableRoles.contains(subrole) {
            keep = true
        } else if textualRoles.contains(role) {
            keep = !shownTitle.isEmpty || !rawValue.isEmpty
        } else {
            keep = false
        }
        guard keep, let f = frame, f.width > 0, f.height > 0 else { continue }
        let id = "\(idPrefix)\(res.elements.count + 1)"
        var value: String? = rawValue.isEmpty ? nil : truncate(rawValue.replacingOccurrences(of: "\n", with: " "), 60)
        if role == "AXSecureTextField" { value = rawValue.isEmpty ? nil : "•••" }
        let info = ElementInfo(id: id, role: role, subrole: subrole, title: truncate(shownTitle, 80), value: value, desc: desc, frame: f)
        res.elements.append(info)
        res.map[id] = el
        if let stop = stopWhen, stop(info) { break }
    }
    return res
}

private func childArray(_ v: AnyObject) -> [AXUIElement] {
    guard CFGetTypeID(v) == CFArrayGetTypeID() else { return [] }
    return (v as! [AnyObject]).compactMap { o in
        CFGetTypeID(o) == AXUIElementGetTypeID() ? (o as! AXUIElement) : nil
    }
}

func doObserve(maxElements: Int, maxDepth: Int, budgetMs: Double = 150) throws -> [String: Any] {
    try requireAX()
    let t0 = nowMs()
    let (app, appEl) = try frontAppElement()
    let window = focusedWindow(appEl)
    var out: [String: Any] = [
        "app": ["name": app.localizedName ?? "", "bundle_id": app.bundleIdentifier ?? "", "pid": Int(app.processIdentifier)],
    ]
    let root = window ?? appEl
    out["window"] = window.map { windowJSON($0) } ?? NSNull()
    let remaining = max(20, budgetMs - (nowMs() - t0))
    let res = walkTree(root: root, maxElements: maxElements, maxDepth: maxDepth, budgetMs: remaining)
    var map = res.map
    let elements = res.elements

    // 焦点元素：在快照里找得到就复用 id，否则补一个 id（只登记映射，不进 elements）
    var focusedJSON: Any = NSNull()
    if let f = axElement(appEl, kAXFocusedUIElementAttribute as String) {
        let role = axString(f, kAXRoleAttribute as String) ?? ""
        var title = axString(f, kAXTitleAttribute as String) ?? ""
        if title.isEmpty { title = axString(f, kAXDescriptionAttribute as String) ?? "" }
        var fid: String?
        for (id, el) in map where CFEqual(el, f) { fid = id; break }
        if fid == nil {
            let id = "e\(elements.count + 1)"
            map[id] = f
            fid = id
        }
        focusedJSON = ["id": fid!, "role": role, "title": truncate(title, 80)]
    }
    out["focused"] = focusedJSON
    out["elements"] = elements.map { $0.json }
    if res.truncated { out["truncated"] = true }
    out["visited"] = res.visited

    elementMap = map
    snapshot = elements
    snapshotMeta = ["app": out["app"]!, "window": out["window"]!]
    hasSnapshot = true
    return out
}

func opObserve(_ ctx: Ctx) throws -> Any {
    let maxEl = max(1, min(try ctx.int("max_elements", 120), 1000))
    let maxDepth = max(1, min(try ctx.int("max_depth", 12), 40))
    let budget = max(30, min(try ctx.num("budget_ms") ?? 150, 2000))
    if ctx.dry && !AXIsProcessTrusted() {
        return ctx.dryResult(["max_elements": maxEl, "max_depth": maxDepth], requires: ["accessibility"])
    }
    // observe 只读，dry 模式下照常执行（ui.* 的 dry 需要快照来解析 id）
    return try doObserve(maxElements: maxEl, maxDepth: maxDepth, budgetMs: budget)
}

func matches(_ e: ElementInfo, _ needle: String, role: String?) -> Bool {
    if let r = role, !r.isEmpty {
        let rl = r.lowercased()
        let full = rl.hasPrefix("ax") ? rl : "ax" + rl
        if e.role.lowercased() != full && e.subrole.lowercased() != full { return false }
    }
    let n = needle.lowercased()
    return e.title.lowercased().contains(n) || (e.value?.lowercased().contains(n) ?? false) || e.desc.lowercased().contains(n)
}

func opFind(_ ctx: Ctx) throws -> Any {
    let text = try ctx.reqStr("text")
    let role = try ctx.str("role")
    if ctx.dry && !AXIsProcessTrusted() {
        return ctx.dryResult(["text": text, "role": role.map { $0 as Any } ?? NSNull()], requires: ["accessibility"])
    }
    let refresh = try ctx.bool("refresh", false)
    if !hasSnapshot || refresh {
        _ = try doObserve(maxElements: 300, maxDepth: 14)
    }
    var hits = snapshot.filter { matches($0, text, role: role) }
    var reobserved = false
    if hits.isEmpty {
        // 快照里没有：界面可能变了，重新看一眼
        _ = try doObserve(maxElements: 300, maxDepth: 14)
        hits = snapshot.filter { matches($0, text, role: role) }
        reobserved = true
    }
    return ["elements": hits.map { $0.json }, "count": hits.count, "reobserved": reobserved]
}

// MARK: - ui.*

func resolveElement(_ ctx: Ctx) throws -> (String, AXUIElement, ElementInfo?) {
    // 元素 id 走 element（信封里的 id 是请求序号）；兼容旧调用方的 id
    let id = try ctx.str("element") ?? ctx.reqStr("id")
    guard let el = elementMap[id] else {
        throw CuaError("element_not_found", "\(id) not in last observe snapshot (call observe first)")
    }
    return (id, el, snapshot.first(where: { $0.id == id }))
}

func elementDescriptor(_ id: String, _ el: AXUIElement, _ info: ElementInfo?) -> [String: Any] {
    if let i = info { return i.json }
    var o: [String: Any] = ["id": id, "role": axString(el, kAXRoleAttribute as String) ?? "", "title": axString(el, kAXTitleAttribute as String) ?? ""]
    if let f = axFrame(el) { o["frame"] = rectJSON(f) }
    return o
}

func opUiPress(_ ctx: Ctx) throws -> Any {
    let (id, el, info) = try resolveElement(ctx)
    let desc = elementDescriptor(id, el, info)
    if ctx.dry { return ctx.dryResult(["element": desc, "action": "AXPress", "fallback": "click_center"], requires: ["accessibility"]) }
    try requireAX()
    let err = axPerform(el, kAXPressAction as String)
    if err == .success { return ["element": desc, "method": "AXPress"] }
    // 回退：点元素中心
    guard let f = axFrame(el) ?? info?.frame, f.width > 0 else {
        throw CuaError("press_failed", "AXPress \(axErrorText(err)) and element has no frame")
    }
    let c = CGPoint(x: f.midX, y: f.midY)
    try mouseClick(at: c, button: .left, count: 1)
    return ["element": desc, "method": "click", "point": [Int(c.x), Int(c.y)], "ax_error": axErrorText(err)]
}

func opUiFocus(_ ctx: Ctx) throws -> Any {
    let (id, el, info) = try resolveElement(ctx)
    let desc = elementDescriptor(id, el, info)
    if ctx.dry { return ctx.dryResult(["element": desc, "action": "set AXFocused=true"], requires: ["accessibility"]) }
    try requireAX()
    let err = axSet(el, kAXFocusedAttribute as String, kCFBooleanTrue)
    if err != .success { throw CuaError("ax_failed", "focus: \(axErrorText(err))") }
    return ["element": desc]
}

func opUiSetValue(_ ctx: Ctx) throws -> Any {
    let (id, el, info) = try resolveElement(ctx)
    guard let text = try ctx.str("text") else { throw badArgs("missing text") }
    let desc = elementDescriptor(id, el, info)
    if ctx.dry { return ctx.dryResult(["element": desc, "action": "set AXValue", "text": text], requires: ["accessibility"]) }
    try requireAX()
    _ = axSet(el, kAXFocusedAttribute as String, kCFBooleanTrue)
    let err = axSet(el, kAXValueAttribute as String, text as CFString)
    if err != .success { throw CuaError("ax_failed", "set_value: \(axErrorText(err))") }
    return ["element": desc]
}

func opUiScrollTo(_ ctx: Ctx) throws -> Any {
    let (id, el, info) = try resolveElement(ctx)
    let desc = elementDescriptor(id, el, info)
    if ctx.dry { return ctx.dryResult(["element": desc, "action": "AXScrollToVisible"], requires: ["accessibility"]) }
    try requireAX()
    let err = axPerform(el, "AXScrollToVisible")
    if err != .success { throw CuaError("ax_failed", "scroll_to: \(axErrorText(err))") }
    return ["element": desc]
}

/// 菜单项标题匹配：精确 → 忽略大小写 → 包含（忽略省略号）。
private func pickByTitle(_ items: [AXUIElement], _ wanted: String) -> (AXUIElement, String)? {
    let titled = items.map { ($0, axString($0, kAXTitleAttribute as String) ?? "") }.filter { !$0.1.isEmpty }
    func norm(_ s: String) -> String {
        s.lowercased().replacingOccurrences(of: "…", with: "").replacingOccurrences(of: "...", with: "").trimmingCharacters(in: .whitespaces)
    }
    if let x = titled.first(where: { $0.1 == wanted }) { return x }
    let w = norm(wanted)
    if let x = titled.first(where: { norm($0.1) == w }) { return x }
    if let x = titled.first(where: { norm($0.1).contains(w) }) { return x }
    return nil
}

func opUiMenu(_ ctx: Ctx) throws -> Any {
    guard let path = try ctx.strArray("path"), !path.isEmpty else { throw badArgs("missing path") }
    if ctx.dry && !AXIsProcessTrusted() {
        return ctx.dryResult(["path": path], requires: ["accessibility"])
    }
    try requireAX()
    let (app, appEl) = try frontAppElement()
    guard let menuBar = axElement(appEl, kAXMenuBarAttribute as String) else {
        throw CuaError("no_menu_bar", app.localizedName ?? "?")
    }
    var current = menuBar
    var resolved: [String] = []
    for (i, wanted) in path.enumerated() {
        var items = axElements(current, kAXChildrenAttribute as String)
        // 菜单栏项 / 子菜单项的 children 是一个 AXMenu，再下一层才是菜单项
        if items.count == 1, axString(items[0], kAXRoleAttribute as String) == "AXMenu" {
            items = axElements(items[0], kAXChildrenAttribute as String)
        }
        guard let (el, title) = pickByTitle(items, wanted) else {
            let avail = items.compactMap { axString($0, kAXTitleAttribute as String) }.filter { !$0.isEmpty }.prefix(30)
            throw CuaError("menu_not_found", "\(wanted) at level \(i + 1); available: \(avail.joined(separator: ", "))")
        }
        resolved.append(title)
        current = el
    }
    let enabled = (axAttr(current, kAXEnabledAttribute as String)).flatMap { stringify($0) } != "0"
    if ctx.dry { return ctx.dryResult(["path": path, "resolved": resolved, "enabled": enabled, "action": "AXPress"], requires: ["accessibility"]) }
    if !enabled { throw CuaError("menu_disabled", resolved.joined(separator: " > ")) }
    let err = axPerform(current, kAXPressAction as String)
    if err != .success { throw CuaError("ax_failed", "menu press: \(axErrorText(err))") }
    return ["resolved": resolved]
}

// MARK: - window.*

func screenVisibleFrameCG(for windowFrame: CGRect) -> CGRect? {
    guard let primary = NSScreen.screens.first else { return nil }
    let primaryH = primary.frame.height
    let center = CGPoint(x: windowFrame.midX, y: windowFrame.midY)
    func toCG(_ r: NSRect) -> CGRect { CGRect(x: r.minX, y: primaryH - r.maxY, width: r.width, height: r.height) }
    let screen = NSScreen.screens.first(where: { toCG($0.frame).contains(center) }) ?? NSScreen.main ?? primary
    return toCG(screen.visibleFrame)
}

private func setFrame(_ w: AXUIElement, _ r: CGRect) -> AXError {
    var p = r.origin
    var s = r.size
    // 先挪再改大小，再挪一次（跨屏 / 尺寸受限时更稳）
    let e1 = axSet(w, kAXPositionAttribute as String, AXValueCreate(.cgPoint, &p)!)
    let e2 = axSet(w, kAXSizeAttribute as String, AXValueCreate(.cgSize, &s)!)
    _ = axSet(w, kAXPositionAttribute as String, AXValueCreate(.cgPoint, &p)!)
    return e1 != .success ? e1 : e2
}

func opWindow(_ ctx: Ctx) throws -> Any {
    if ctx.dry && !AXIsProcessTrusted() {
        return ctx.dryResult(["args": ctx.args.filter { $0.key != "id" && $0.key != "op" }], requires: ["accessibility"])
    }
    try requireAX()
    if ctx.op == "window.focus" {
        let (app, appEl) = try frontAppElement()
        let wins = axElements(appEl, kAXWindowsAttribute as String)
        var target: AXUIElement?
        if let t = try ctx.str("title"), !t.isEmpty {
            target = wins.first(where: { (axString($0, kAXTitleAttribute as String) ?? "").lowercased().contains(t.lowercased()) })
            if target == nil { throw CuaError("window_not_found", t) }
        } else {
            target = focusedWindow(appEl)
        }
        guard let w = target else { throw CuaError("no_window", app.localizedName ?? "?") }
        if ctx.dry { return ctx.dryResult(["window": windowJSON(w), "action": "raise"], requires: ["accessibility"]) }
        _ = axPerform(w, kAXRaiseAction as String)
        _ = axSet(w, kAXMainAttribute as String, kCFBooleanTrue)
        activate(app)
        return ["window": windowJSON(w)]
    }

    let (_, _, w) = try requireWindow()
    let before = windowJSON(w)
    var action: [String: Any] = [:]
    var perform: () -> AXError = { .success }

    switch ctx.op {
    case "window.close":
        guard let b = axElement(w, kAXCloseButtonAttribute as String) else { throw CuaError("unsupported", "window has no close button") }
        action = ["action": "press close button"]
        perform = { axPerform(b, kAXPressAction as String) }
    case "window.minimize":
        action = ["action": "set AXMinimized=true"]
        perform = { axSet(w, kAXMinimizedAttribute as String, kCFBooleanTrue) }
    case "window.zoom":
        guard let b = axElement(w, kAXZoomButtonAttribute as String) else { throw CuaError("unsupported", "window has no zoom button") }
        action = ["action": "press zoom button"]
        perform = { axPerform(b, kAXPressAction as String) }
    case "window.fullscreen":
        let cur = axAttr(w, "AXFullScreen").flatMap { stringify($0) } == "1"
        let on = try ctx.bool("on", !cur)
        action = ["action": "set AXFullScreen=\(on)", "was_fullscreen": cur]
        perform = { axSet(w, "AXFullScreen", (on ? kCFBooleanTrue : kCFBooleanFalse)!) }
    case "window.move":
        var p = CGPoint(x: try ctx.reqNum("x"), y: try ctx.reqNum("y"))
        action = ["action": "set position", "to": [Int(p.x), Int(p.y)]]
        perform = { axSet(w, kAXPositionAttribute as String, AXValueCreate(.cgPoint, &p)!) }
    case "window.resize":
        let width = try ctx.reqNum("w"), height = try ctx.reqNum("h")
        guard width > 0, height > 0 else { throw badArgs("w/h must be > 0") }
        var s = CGSize(width: width, height: height)
        action = ["action": "set size", "to": [Int(width), Int(height)]]
        perform = { axSet(w, kAXSizeAttribute as String, AXValueCreate(.cgSize, &s)!) }
    case "window.tile":
        let side = (try ctx.reqStr("side")).lowercased()
        guard let cur = axFrame(w), let vf = screenVisibleFrameCG(for: cur) else { throw CuaError("no_screen", "cannot determine screen") }
        let r: CGRect
        switch side {
        case "left": r = CGRect(x: vf.minX, y: vf.minY, width: vf.width / 2, height: vf.height)
        case "right": r = CGRect(x: vf.minX + vf.width / 2, y: vf.minY, width: vf.width / 2, height: vf.height)
        case "top": r = CGRect(x: vf.minX, y: vf.minY, width: vf.width, height: vf.height / 2)
        case "bottom": r = CGRect(x: vf.minX, y: vf.minY + vf.height / 2, width: vf.width, height: vf.height / 2)
        case "full", "fill", "max", "maximize": r = vf
        default: throw badArgs("side must be left|right|top|bottom|full")
        }
        action = ["action": "set frame", "side": side, "to": rectJSON(r)]
        perform = { setFrame(w, r) }
    default:
        throw CuaError("unknown_op", ctx.op)
    }
    if ctx.dry {
        var o = action
        o["window"] = before
        return ctx.dryResult(o, requires: ["accessibility"])
    }
    let err = perform()
    if err != .success { throw CuaError("ax_failed", "\(ctx.op): \(axErrorText(err))") }
    var o = action
    o["window"] = before
    if ctx.op != "window.close" && ctx.op != "window.minimize", let f = axFrame(w) { o["frame"] = rectJSON(f) }
    return o
}

// MARK: - wait_for 的界面文字快速检索

/// 在前台 app 焦点窗口里找文字（小预算，不动快照）。
func quickFindText(_ text: String, budgetMs: Double = 80) -> ElementInfo? {
    guard AXIsProcessTrusted(), let app = frontmostApp() else { return nil }
    let appEl = AXUIElementCreateApplication(app.processIdentifier)
    guard let root = focusedWindow(appEl) else { return nil }
    if (axString(root, kAXTitleAttribute as String) ?? "").lowercased().contains(text.lowercased()) {
        return ElementInfo(id: "w1", role: "AXWindow", subrole: "", title: axString(root, kAXTitleAttribute as String) ?? "", value: nil, desc: "", frame: axFrame(root) ?? .zero)
    }
    let res = walkTree(root: root, maxElements: 2000, maxDepth: 20, budgetMs: budgetMs, idPrefix: "q") { matches($0, text, role: nil) }
    return res.elements.last.flatMap { matches($0, text, role: nil) ? $0 : nil }
}
