// cua-helper 公共底座：错误类型、参数读取、JSON Lines 输出、计时、dry-run 判定。
// stdout 只允许写协议行（经 emit），日志一律走 stderr（logErr）。
import Foundation
import ApplicationServices

/// 协议错误：序列化成 "<code>: <message>"。
struct CuaError: Error {
    let code: String
    let message: String
    init(_ code: String, _ message: String) {
        self.code = code
        self.message = message
    }
    var text: String { "\(code): \(message)" }
}

func badArgs(_ msg: String) -> CuaError { CuaError("bad_args", msg) }

/// 单个请求的上下文：参数 + 是否 dry-run。
struct Ctx {
    let op: String
    let args: [String: Any]
    let dry: Bool

    func has(_ key: String) -> Bool {
        if let v = args[key], !(v is NSNull) { return true }
        return false
    }

    func str(_ key: String) throws -> String? {
        guard let v = args[key], !(v is NSNull) else { return nil }
        if let s = v as? String { return s }
        if let n = v as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() { return n.stringValue }
        throw badArgs("\(key) must be a string")
    }

    func reqStr(_ key: String) throws -> String {
        guard let s = try str(key), !s.isEmpty else { throw badArgs("missing \(key)") }
        return s
    }

    func num(_ key: String) throws -> Double? {
        guard let v = args[key], !(v is NSNull) else { return nil }
        if let n = v as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() { return n.doubleValue }
        if let s = v as? String, let d = Double(s.trimmingCharacters(in: .whitespaces)) { return d }
        throw badArgs("\(key) must be a number")
    }

    func reqNum(_ key: String) throws -> Double {
        guard let d = try num(key) else { throw badArgs("missing \(key)") }
        guard d.isFinite else { throw badArgs("\(key) must be finite") }
        return d
    }

    func int(_ key: String, _ def: Int) throws -> Int {
        guard let d = try num(key) else { return def }
        guard d.isFinite else { throw badArgs("\(key) must be finite") }
        return Int(d.rounded())
    }

    func bool(_ key: String, _ def: Bool) throws -> Bool {
        guard let v = args[key], !(v is NSNull) else { return def }
        if let n = v as? NSNumber { return n.boolValue }
        if let s = v as? String {
            switch s.lowercased() {
            case "true", "1", "yes", "on": return true
            case "false", "0", "no", "off": return false
            default: break
            }
        }
        throw badArgs("\(key) must be a boolean")
    }

    func strArray(_ key: String) throws -> [String]? {
        guard let v = args[key], !(v is NSNull) else { return nil }
        if let a = v as? [Any] {
            return try a.map { item in
                guard let s = item as? String else { throw badArgs("\(key) must be an array of strings") }
                return s
            }
        }
        // 兼容 "文件>新建窗口" 这种字符串写法
        if let s = v as? String {
            return s.split(whereSeparator: { $0 == ">" || $0 == "/" || $0 == "→" })
                .map { $0.trimmingCharacters(in: .whitespaces) }
                .filter { !$0.isEmpty }
        }
        throw badArgs("\(key) must be an array of strings")
    }

    /// dry-run 描述符：{"dry":true,"op":..., ...resolved}
    func dryResult(_ extra: [String: Any] = [:], requires: [String] = []) -> [String: Any] {
        var out: [String: Any] = ["dry": true, "op": op]
        if !requires.isEmpty {
            out["requires"] = requires
            if requires.contains("accessibility") { out["accessibility"] = AXIsProcessTrusted() }
            if requires.contains("post_events") { out["post_events"] = canPostEvents() }
        }
        for (k, v) in extra { out[k] = v }
        return out
    }
}

/// 进程级 dry-run：CUA_DRY_RUN=1/true。
let envDryRun: Bool = {
    let v = ProcessInfo.processInfo.environment["CUA_DRY_RUN"]?.lowercased() ?? ""
    return v == "1" || v == "true" || v == "yes"
}()

func logErr(_ msg: String) {
    FileHandle.standardError.write(("[cua-helper] " + msg + "\n").data(using: .utf8)!)
}

/// 写一行协议输出（只由串行工作队列 / 启动阶段调用）。
func emit(_ obj: [String: Any]) {
    let data: Data
    do {
        data = try JSONSerialization.data(withJSONObject: sanitizeJSON(obj), options: [.withoutEscapingSlashes])
    } catch {
        logErr("json encode failed: \(error)")
        let fallback = "{\"id\":\(obj["id"] ?? "null"),\"ok\":false,\"error\":\"internal: json encode failed\",\"ms\":0}\n"
        FileHandle.standardOutput.write(fallback.data(using: .utf8)!)
        return
    }
    var line = data
    line.append(0x0A)
    FileHandle.standardOutput.write(line)
}

/// 把 CGFloat / NaN 等转成 JSONSerialization 可接受的值。
func sanitizeJSON(_ v: Any) -> Any {
    switch v {
    case let d as [String: Any]:
        var out: [String: Any] = [:]
        for (k, x) in d { out[k] = sanitizeJSON(x) }
        return out
    case let a as [Any]:
        return a.map { sanitizeJSON($0) }
    case let f as CGFloat:
        return cleanNumber(Double(f))
    case let d as Double:
        return cleanNumber(d)
    default:
        return v
    }
}

/// 浮点数保留两位小数输出（避免 JSONSerialization 打出 0.82999999999999996 这类尾巴）。
func cleanNumber(_ d: Double) -> Any {
    guard d.isFinite else { return 0 }
    if d == d.rounded(), abs(d) < 1e15 { return Int(d) }
    return NSDecimalNumber(string: String(format: "%.2f", d))
}

/// 单调时钟毫秒。
func nowMs() -> Double {
    Double(DispatchTime.now().uptimeNanoseconds) / 1_000_000
}

func round2(_ v: Double) -> Double { (v * 100).rounded() / 100 }

func sleepMs(_ ms: Double) {
    if ms > 0 { usleep(useconds_t(ms * 1000)) }
}

/// 是否能向 HID 注入事件（键鼠 / 媒体键）：辅助功能信任或 PostEvent 授权任一即可。
/// CGPreflightPostEventAccess 未授权时每次约 6ms，结果缓存 10s（只在串行工作队列上访问）。
private var postEventCache: (value: Bool, at: Double)?

func preflightPostEvents() -> Bool {
    let now = nowMs()
    if let c = postEventCache, now - c.at < 10_000 { return c.value }
    var v = false
    if #available(macOS 10.15, *) { v = CGPreflightPostEventAccess() }
    postEventCache = (v, now)
    return v
}

/// 刚向系统请求过 PostEvent 授权：清掉 10 秒缓存，让紧随其后的 permissionsJSON 读到最新状态（只在串行工作队列上访问）。
func resetPostEventsCache() {
    postEventCache = nil
}

func canPostEvents() -> Bool {
    if AXIsProcessTrusted() { return true }
    return preflightPostEvents()
}

/// 非 dry 时要求辅助功能权限。
func requireAX() throws {
    if !AXIsProcessTrusted() {
        throw CuaError("no_accessibility", "accessibility permission not granted to this process (System Settings → Privacy & Security → Accessibility)")
    }
}

/// 非 dry 时要求能注入事件。
func requirePostEvents() throws {
    if !canPostEvents() {
        throw CuaError("no_accessibility", "not allowed to post input events (grant Accessibility to the host app)")
    }
}
