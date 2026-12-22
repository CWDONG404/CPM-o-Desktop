// 键鼠与媒体键注入：key.press / key.type / edit.* / tab.* / mouse.* / media.*。
// 全部走 CGEvent 投递到 HID 层；虚拟键码按 US 布局表（与输入法无关的文字输入走 keyboardSetUnicodeString）。
import AppKit
import CoreGraphics
import Foundation

// MARK: - 键码表

let keyCodes: [String: CGKeyCode] = {
    var m: [String: CGKeyCode] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
        "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
        "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26,
        "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
        "return": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43,
        "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50,
        "delete": 51, "escape": 53,
        "f17": 64, "f18": 79, "f19": 80, "f20": 90,
        "f5": 96, "f6": 97, "f7": 98, "f3": 99, "f8": 100, "f9": 101, "f11": 103,
        "f13": 105, "f16": 106, "f14": 107, "f10": 109, "f12": 111, "f15": 113,
        "help": 114, "home": 115, "pageup": 116, "forwarddelete": 117, "f4": 118,
        "end": 119, "f2": 120, "pagedown": 121, "f1": 122,
        "left": 123, "right": 124, "down": 125, "up": 126,
    ]
    // 别名
    let aliases: [String: String] = [
        "enter": "return", "ret": "return", "esc": "escape", "backspace": "delete", "bs": "delete",
        "del": "forwarddelete", "fwddelete": "forwarddelete", "pgup": "pageup", "pgdn": "pagedown",
        "page_up": "pageup", "page_down": "pagedown", "arrowup": "up", "arrowdown": "down",
        "arrowleft": "left", "arrowright": "right", "spacebar": "space", "minus": "-", "equal": "=",
        "equals": "=", "comma": ",", "period": ".", "dot": ".", "slash": "/", "backslash": "\\",
        "semicolon": ";", "quote": "'", "backtick": "`", "grave": "`", "leftbracket": "[", "rightbracket": "]",
    ]
    for (a, k) in aliases { m[a] = m[k] }
    return m
}()

/// 需要带 fn 标志的键（方向键 / 导航键 / F 键，与真实键盘一致）。
private let fnKeys: Set<CGKeyCode> = [64, 79, 80, 90, 96, 97, 98, 99, 100, 101, 103, 105, 106, 107, 109, 111, 113,
                                      114, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 126]
private let arrowKeys: Set<CGKeyCode> = [123, 124, 125, 126]

let modifierFlags: [String: (String, CGEventFlags)] = [
    "cmd": ("cmd", .maskCommand), "command": ("cmd", .maskCommand), "⌘": ("cmd", .maskCommand), "meta": ("cmd", .maskCommand), "super": ("cmd", .maskCommand), "win": ("cmd", .maskCommand),
    "shift": ("shift", .maskShift), "⇧": ("shift", .maskShift),
    "alt": ("alt", .maskAlternate), "option": ("alt", .maskAlternate), "opt": ("alt", .maskAlternate), "⌥": ("alt", .maskAlternate),
    "ctrl": ("ctrl", .maskControl), "control": ("ctrl", .maskControl), "⌃": ("ctrl", .maskControl),
    "fn": ("fn", .maskSecondaryFn),
]

struct KeyCombo {
    let spec: String
    let key: String
    let keyCode: CGKeyCode
    let modifiers: [String]
    let flags: CGEventFlags

    var json: [String: Any] {
        ["keys": spec, "key": key, "keycode": Int(keyCode), "modifiers": modifiers, "flags": Int(flags.rawValue)]
    }
}

/// "cmd+shift+t" → KeyCombo。末尾的 "+" 允许表示加号键之外的写法不支持；"cmd++" 视为 cmd+=（US 布局加号同键）。
func parseKeyCombo(_ raw: String) throws -> KeyCombo {
    let spec = raw.trimmingCharacters(in: .whitespaces)
    guard !spec.isEmpty else { throw badArgs("empty keys") }
    var parts: [String]
    if spec.hasSuffix("++") {
        parts = String(spec.dropLast(2)).split(separator: "+").map(String.init) + ["="]
    } else if spec == "+" {
        parts = ["="]
    } else {
        parts = spec.split(separator: "+", omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }
    }
    parts = parts.filter { !$0.isEmpty }
    guard let keyRaw = parts.last else { throw badArgs("invalid keys: \(raw)") }
    var flags: CGEventFlags = []
    var mods: [String] = []
    for m in parts.dropLast() {
        guard let (name, f) = modifierFlags[m.lowercased()] else {
            throw badArgs("unknown modifier '\(m)' in '\(raw)'")
        }
        if !mods.contains(name) { mods.append(name) }
        flags.insert(f)
    }
    let key = keyRaw.count == 1 ? keyRaw.lowercased() : keyRaw.lowercased()
    var code = keyCodes[key]
    if code == nil, keyRaw.count == 1, let upperMap = shiftedChars[keyRaw] {
        // 直接写了 "!" "?" 之类：换成 shift + 基础键
        code = keyCodes[upperMap]
        flags.insert(.maskShift)
        if !mods.contains("shift") { mods.append("shift") }
    }
    if code == nil, keyRaw.count == 1, keyRaw.uppercased() == keyRaw, keyRaw.lowercased() != keyRaw {
        code = keyCodes[keyRaw.lowercased()]
    }
    guard let kc = code else { throw badArgs("unknown key '\(keyRaw)' in '\(raw)'") }
    if fnKeys.contains(kc) { flags.insert(.maskSecondaryFn) }
    if arrowKeys.contains(kc) { flags.insert(.maskNumericPad) }
    return KeyCombo(spec: spec, key: key, keyCode: kc, modifiers: mods, flags: flags)
}

private let shiftedChars: [String: String] = [
    "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0",
    "_": "-", "{": "[", "}": "]", ":": ";", "\"": "'", "<": ",", ">": ".", "?": "/", "~": "`", "|": "\\",
]

private let eventSource: CGEventSource? = CGEventSource(stateID: .hidSystemState)

func postKey(_ combo: KeyCombo) {
    let down = CGEvent(keyboardEventSource: eventSource, virtualKey: combo.keyCode, keyDown: true)
    let up = CGEvent(keyboardEventSource: eventSource, virtualKey: combo.keyCode, keyDown: false)
    down?.flags = combo.flags
    up?.flags = combo.flags
    down?.post(tap: .cghidEventTap)
    usleep(8_000)
    up?.post(tap: .cghidEventTap)
}

/// 发送一个组合键（dry 时只返回解析结果）。
func sendCombo(_ ctx: Ctx, _ spec: String, extra: [String: Any] = [:]) throws -> Any {
    let combo = try parseKeyCombo(spec)
    var out = combo.json
    for (k, v) in extra { out[k] = v }
    if ctx.dry { return ctx.dryResult(out, requires: ["post_events"]) }
    try requirePostEvents()
    // 复制 / 剪切：确认剪贴板真的变了。没选中东西时应用不会写剪贴板，接着粘贴就会贴出之前的旧内容
    let copies = combo.modifiers == ["cmd"] && (combo.key == "c" || combo.key == "x")
    let before = NSPasteboard.general.changeCount
    postKey(combo)
    if copies {
        let deadline = Date().addingTimeInterval(COPY_CONFIRM_MS / 1000)
        while NSPasteboard.general.changeCount == before && Date() < deadline { usleep(20_000) }
        guard NSPasteboard.general.changeCount != before else {
            throw CuaError("nothing_copied", "剪贴板没有变化：当前没有选中可复制的内容")
        }
        out["copied"] = true
    }
    return out
}

/// 复制后等剪贴板变化的上限（ms）。
private let COPY_CONFIRM_MS = 800.0

func opKeyPress(_ ctx: Ctx) throws -> Any {
    let keys = try ctx.reqStr("keys")
    let repeatN = max(1, min(try ctx.int("repeat", 1), 50))
    if repeatN == 1 { return try sendCombo(ctx, keys) }
    let combo = try parseKeyCombo(keys)
    var out = combo.json
    out["repeat"] = repeatN
    if ctx.dry { return ctx.dryResult(out, requires: ["post_events"]) }
    try requirePostEvents()
    for _ in 0..<repeatN { postKey(combo); usleep(15_000) }
    return out
}

/// 把 UTF-16 序列切成 ≤limit 的块，且不切断代理对。
func utf16Chunks(_ s: String, limit: Int = 20) -> [[UniChar]] {
    let units = Array(s.utf16)
    var chunks: [[UniChar]] = []
    var i = 0
    while i < units.count {
        var end = min(i + limit, units.count)
        if end < units.count, UTF16.isLeadSurrogate(units[end - 1]) { end -= 1 }
        if end <= i { end = min(i + 2, units.count) }
        chunks.append(Array(units[i..<end]))
        i = end
    }
    return chunks
}

func typeUnicode(_ units: [UniChar]) {
    var u = units
    let down = CGEvent(keyboardEventSource: eventSource, virtualKey: 0, keyDown: true)
    let up = CGEvent(keyboardEventSource: eventSource, virtualKey: 0, keyDown: false)
    down?.flags = []
    up?.flags = []
    down?.keyboardSetUnicodeString(stringLength: u.count, unicodeString: &u)
    up?.keyboardSetUnicodeString(stringLength: u.count, unicodeString: &u)
    down?.post(tap: .cghidEventTap)
    up?.post(tap: .cghidEventTap)
}

func opKeyType(_ ctx: Ctx) throws -> Any {
    guard let text = try ctx.str("text") else { throw badArgs("missing text") }
    // 换行拆成回车键（很多输入框不认 unicode 里的 \n）
    let lines = text.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
    let chunkCount = lines.reduce(0) { $0 + utf16Chunks($1).count }
    let info: [String: Any] = ["chars": text.count, "utf16": text.utf16.count, "chunks": chunkCount, "newlines": lines.count - 1]
    if ctx.dry { return ctx.dryResult(info.merging(["text": text]) { a, _ in a }, requires: ["post_events"]) }
    try requirePostEvents()
    let ret = try parseKeyCombo("return")
    for (li, line) in lines.enumerated() {
        if li > 0 { postKey(ret); usleep(10_000) }
        for c in utf16Chunks(line) {
            typeUnicode(c)
            usleep(4_000)
        }
    }
    return info
}

let editCombos: [String: String] = [
    "edit.copy": "cmd+c", "edit.paste": "cmd+v", "edit.cut": "cmd+x",
    "edit.undo": "cmd+z", "edit.redo": "cmd+shift+z", "edit.select_all": "cmd+a",
    "tab.new": "cmd+t", "tab.close": "cmd+w",
]

func opEditCombo(_ ctx: Ctx) throws -> Any {
    guard let spec = editCombos[ctx.op] else { throw CuaError("unknown_op", ctx.op) }
    return try sendCombo(ctx, spec)
}

func opTabActivate(_ ctx: Ctx) throws -> Any {
    guard let idx = try ctx.num("index") else { throw badArgs("missing index") }
    let n = Int(idx)
    guard Double(n) == idx, (1...9).contains(n) else { throw badArgs("index must be 1-9") }
    return try sendCombo(ctx, "cmd+\(n)", extra: ["index": n])
}

// MARK: - 鼠标

func currentMouseLocation() -> CGPoint {
    CGEvent(source: nil)?.location ?? .zero
}

private func post(_ type: CGEventType, _ p: CGPoint, _ button: CGMouseButton, clickState: Int64 = 1) {
    let e = CGEvent(mouseEventSource: eventSource, mouseType: type, mouseCursorPosition: p, mouseButton: button)
    e?.setIntegerValueField(.mouseEventClickState, value: clickState)
    e?.post(tap: .cghidEventTap)
}

func mouseClick(at p: CGPoint, button: CGMouseButton, count: Int) throws {
    try requirePostEvents()
    let (downT, upT): (CGEventType, CGEventType) = {
        switch button {
        case .right: return (.rightMouseDown, .rightMouseUp)
        case .center: return (.otherMouseDown, .otherMouseUp)
        default: return (.leftMouseDown, .leftMouseUp)
        }
    }()
    post(.mouseMoved, p, button)
    usleep(10_000)
    for i in 1...max(1, count) {
        post(downT, p, button, clickState: Int64(i))
        usleep(10_000)
        post(upT, p, button, clickState: Int64(i))
        if i < count { usleep(30_000) }
    }
}

func parseButton(_ s: String?) throws -> (CGMouseButton, String) {
    switch (s ?? "left").lowercased() {
    case "left", "l": return (.left, "left")
    case "right", "r": return (.right, "right")
    case "middle", "center", "m": return (.center, "middle")
    default: throw badArgs("button must be left|right|middle")
    }
}

func point(_ ctx: Ctx, _ xk: String = "x", _ yk: String = "y") throws -> CGPoint {
    CGPoint(x: try ctx.reqNum(xk), y: try ctx.reqNum(yk))
}

func opMouse(_ ctx: Ctx) throws -> Any {
    switch ctx.op {
    case "mouse.move":
        let p = try point(ctx)
        let out: [String: Any] = ["to": [p.x, p.y]]
        if ctx.dry { return ctx.dryResult(out, requires: ["post_events"]) }
        try requirePostEvents()
        post(.mouseMoved, p, .left)
        return out
    case "mouse.click", "mouse.double_click", "mouse.right_click":
        let p = try point(ctx)
        var (button, bname) = try parseButton(try ctx.str("button"))
        var count = max(1, min(try ctx.int("count", 1), 3))
        if ctx.op == "mouse.double_click" { count = 2 }
        if ctx.op == "mouse.right_click" { (button, bname) = (.right, "right") }
        let out: [String: Any] = ["at": [p.x, p.y], "button": bname, "count": count]
        if ctx.dry { return ctx.dryResult(out, requires: ["post_events"]) }
        try mouseClick(at: p, button: button, count: count)
        return out
    case "mouse.drag":
        let a = try point(ctx)
        let b = try point(ctx, "x2", "y2")
        let out: [String: Any] = ["from": [a.x, a.y], "to": [b.x, b.y]]
        if ctx.dry { return ctx.dryResult(out, requires: ["post_events"]) }
        try requirePostEvents()
        post(.mouseMoved, a, .left)
        usleep(10_000)
        post(.leftMouseDown, a, .left)
        usleep(30_000)
        let steps = 12
        for i in 1...steps {
            let t = CGFloat(i) / CGFloat(steps)
            post(.leftMouseDragged, CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t), .left)
            usleep(12_000)
        }
        post(.leftMouseUp, b, .left)
        return out
    case "mouse.scroll":
        let dir = (try ctx.str("direction") ?? "down").lowercased()
        let amount = max(1, min(try ctx.int("amount", 5), 100))
        var dy: Int32 = 0, dx: Int32 = 0
        switch dir {
        case "up": dy = Int32(amount)
        case "down": dy = -Int32(amount)
        case "left": dx = Int32(amount)
        case "right": dx = -Int32(amount)
        default: throw badArgs("direction must be up|down|left|right")
        }
        var out: [String: Any] = ["direction": dir, "amount": amount, "unit": "line"]
        var at: CGPoint?
        if ctx.has("x") || ctx.has("y") {
            at = try point(ctx)
            out["at"] = [at!.x, at!.y]
        }
        if ctx.dry { return ctx.dryResult(out, requires: ["post_events"]) }
        try requirePostEvents()
        if let p = at { post(.mouseMoved, p, .left); usleep(15_000) }
        let e = CGEvent(scrollWheelEvent2Source: eventSource, units: .line, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0)
        e?.post(tap: .cghidEventTap)
        return out
    default:
        throw CuaError("unknown_op", ctx.op)
    }
}

// MARK: - 媒体键

private let mediaKeys: [String: Int] = ["media.play_pause": 16, "media.next": 17, "media.prev": 18]

private func postMediaKey(_ key: Int, down: Bool) {
    let flags = NSEvent.ModifierFlags(rawValue: down ? 0xA00 : 0xB00)
    let data1 = (key << 16) | ((down ? 0xA : 0xB) << 8)
    let ev = NSEvent.otherEvent(with: .systemDefined, location: .zero, modifierFlags: flags, timestamp: 0,
                                windowNumber: 0, context: nil, subtype: 8, data1: data1, data2: -1)
    ev?.cgEvent?.post(tap: .cghidEventTap)
}

func opMedia(_ ctx: Ctx) throws -> Any {
    guard let key = mediaKeys[ctx.op] else { throw CuaError("unknown_op", ctx.op) }
    let out: [String: Any] = ["nx_keytype": key]
    if ctx.dry { return ctx.dryResult(out, requires: ["post_events"]) }
    try requirePostEvents()
    // NSEvent 构造放主线程更稳
    DispatchQueue.main.sync {
        postMediaKey(key, down: true)
        usleep(5_000)
        postMediaKey(key, down: false)
    }
    return out
}
