// 文件 / 文件夹：file.open 按名字打开、file.copy 按名字放进剪贴板（都不点界面）。
// 解析顺序：绝对 / ~ 路径直接用 → 常用目录（桌面 / 文稿 / 下载 / 家目录）里名字精确命中（忽略大小写，可省扩展名）
// → Spotlight（mdfind -name，按「精确 > 前缀 > 包含」「常用目录优先」「路径短优先」排序）。
// 找到即用默认应用打开（文件夹 = 访达）；同名多个时开最优的那个，并把其余候选一起返回。
import AppKit
import UniformTypeIdentifiers
import Foundation

private let baseDirs: [String] = {
    let home = NSHomeDirectory()
    return ["Desktop", "Documents", "Downloads"].map { "\(home)/\($0)" } + [home]
}()

/// 前台是访达时它当前窗口的文件夹（「打开里面的 xx」最该先找这里）；不是访达或读不到返回 nil。
private func frontFinderFolder() -> String? {
    guard NSWorkspace.shared.frontmostApplication?.bundleIdentifier == "com.apple.finder" else { return nil }
    let script = "tell application \"Finder\" to if (count of Finder windows) > 0 then return POSIX path of (target of front Finder window as alias)"
    guard let out = try? runAppleScript(script).stringValue, !out.isEmpty else { return nil }
    return out.hasSuffix("/") && out.count > 1 ? String(out.dropLast()) : out
}

/// 本次查找的目录顺序：访达当前文件夹（及其下一层子文件夹）→ 桌面 / 文稿 / 下载 / 家目录。
private var commonDirs: [String] = baseDirs

private func stem(_ name: String) -> String {
    (name as NSString).deletingPathExtension
}

/// 名字匹配等级：0 精确（含 / 不含扩展名）、1 前缀、2 包含、3 按顺序含全部字（口语里的「xx 报告」对 xx_…_报告）、nil 不匹配。
private func matchRank(_ fileName: String, _ query: String) -> Int? {
    let f = fileName.lowercased(), q = query.lowercased()
    if f == q || stem(f) == q { return 0 }
    if f.hasPrefix(q) { return 1 }
    if f.contains(q) { return 2 }
    var it = f.makeIterator()
    for ch in q where !ch.isWhitespace {
        var hit = false
        while let c = it.next() { if c == ch { hit = true; break } }
        if !hit { return nil }
    }
    return 3
}

private func spotlight(_ query: String, limit: Int) -> [String] {
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/mdfind")
    proc.arguments = ["-name", query]
    let pipe = Pipe()
    proc.standardOutput = pipe
    proc.standardError = FileHandle.nullDevice
    do { try proc.run() } catch { return [] }
    // mdfind 结果多时很慢：最多等 1.5s，读到的先用
    let deadline = Date().addingTimeInterval(1.5)
    while proc.isRunning && Date() < deadline { usleep(20_000) }
    if proc.isRunning { proc.terminate() }
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    let lines = String(decoding: data, as: UTF8.self).split(separator: "\n").map(String.init)
    let noise = ["/Library/", "/node_modules/", "/.Trash/", "/.cache/", "/.git/", ".app/Contents/"]
    return Array(lines.filter { p in !noise.contains(where: { p.contains($0) }) }.prefix(limit * 20))
}

private func score(_ path: String, _ query: String) -> (Int, Int, Int)? {
    guard let rank = matchRank((path as NSString).lastPathComponent, query) else { return nil }
    let parent = (path as NSString).deletingLastPathComponent
    let common = commonDirs.firstIndex(of: parent) ?? (commonDirs.contains(where: { path.hasPrefix($0 + "/") && $0 != NSHomeDirectory() }) ? commonDirs.count : commonDirs.count + 1)
    return (rank, common, path.count)
}

/// 系统标准文件夹的中文叫法（访达里显示本地化名，磁盘上是英文目录名）。
private let standardFolders: [String: String] = {
    let home = NSHomeDirectory()
    return [
        "桌面": "\(home)/Desktop", "文稿": "\(home)/Documents", "文档": "\(home)/Documents", "下载": "\(home)/Downloads",
        "图片": "\(home)/Pictures", "音乐": "\(home)/Music", "影片": "\(home)/Movies", "视频": "\(home)/Movies",
        "应用程序": "/Applications", "个人": home, "主目录": home, "家目录": home,
    ]
}()

func resolveFile(_ raw: String, limit: Int = 5) -> [String] {
    var q = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if q.isEmpty { return [] }
    for suffix in ["文件夹", "目录"] where q.hasSuffix(suffix) && q.count > suffix.count {
        let base = String(q.dropLast(suffix.count))
        if standardFolders[base] != nil { q = base }
    }
    if let std = standardFolders[q] { return [std] }
    var dirs = baseDirs
    if let finder = frontFinderFolder() {
        var front = [finder]
        let subs = (try? FileManager.default.contentsOfDirectory(atPath: finder)) ?? []
        for n in subs.prefix(200) where !n.hasPrefix(".") {
            var isDir: ObjCBool = false
            let p = "\(finder)/\(n)"
            if FileManager.default.fileExists(atPath: p, isDirectory: &isDir), isDir.boolValue, !n.hasSuffix(".app") { front.append(p) }
        }
        dirs = front + baseDirs.filter { $0 != finder }
    }
    commonDirs = dirs
    if q.hasPrefix("/") || q.hasPrefix("~") {
        let p = (q as NSString).expandingTildeInPath
        return FileManager.default.fileExists(atPath: p) ? [p] : []
    }
    var found: [String] = []
    let fm = FileManager.default
    for dir in commonDirs {
        guard let names = try? fm.contentsOfDirectory(atPath: dir) else { continue }
        for n in names where !n.hasPrefix(".") && matchRank(n, q) != nil { found.append("\(dir)/\(n)") }
    }
    // 常用目录里没有精确命中才问 Spotlight（精确命中最常见、也最快：几毫秒）
    if !found.contains(where: { matchRank(($0 as NSString).lastPathComponent, q) == 0 }) {
        found += spotlight(q, limit: limit)
        // 整句搜不到：用前面一截再搜一次，交给按顺序含全部字的规则过滤（「全双工智能体报告」→ 搜「全双工智能」）
        if found.isEmpty && q.count >= 4 { found += spotlight(String(q.prefix(max(2, q.count * 2 / 3))), limit: limit) }
    }
    let ranked = found.compactMap { p -> (String, (Int, Int, Int))? in score(p, q).map { (p, $0) } }
        .sorted { a, b in a.1 < b.1 }
        .map { $0.0 }
    var seen = Set<String>()
    return Array(ranked.filter { seen.insert($0).inserted }.prefix(limit))
}

func opFileOpen(_ ctx: Ctx) throws -> Any {
    let query = try ctx.str("path") ?? ctx.reqStr("name")
    let candidates = resolveFile(query)
    guard let best = candidates.first else { throw CuaError("file_not_found", query) }
    var isDir: ObjCBool = false
    FileManager.default.fileExists(atPath: best, isDirectory: &isDir)
    let url = URL(fileURLWithPath: best)
    var out: [String: Any] = ["path": best, "folder": isDir.boolValue, "candidates": candidates]
    if let app = NSWorkspace.shared.urlForApplication(toOpen: url) { out["handler"] = app.path }
    if ctx.dry { return ctx.dryResult(out) }
    out["opened"] = NSWorkspace.shared.open(url)
    return out
}

func opFileFind(_ ctx: Ctx) throws -> Any {
    let query = try ctx.reqStr("name")
    let limit = max(1, min(try ctx.int("limit", 5), 20))
    return ["candidates": resolveFile(query, limit: limit)]
}

/// 图片附带原图数据的上限：再大转 PNG / TIFF 太慢，只放文件本身。
private let IMAGE_DATA_MAX_BYTES = 20 * 1024 * 1024

/// file.copy：按名字找到文件（同 file.open），把文件放进剪贴板（不点界面）。
/// 写的是文件本身（访达里能粘出文件、聊天输入框能当附件）；图片再附上图片数据，只认图片的输入框粘进来也是原图。
func opFileCopy(_ ctx: Ctx) throws -> Any {
    let query = try ctx.str("path") ?? ctx.reqStr("name")
    let candidates = resolveFile(query)
    guard let best = candidates.first else { throw CuaError("file_not_found", query) }
    let url = URL(fileURLWithPath: best)
    let type = UTType(filenameExtension: url.pathExtension)
    let isImage = type?.conforms(to: .image) == true
    var out: [String: Any] = ["path": best, "candidates": candidates, "image": isImage]
    if ctx.dry { return ctx.dryResult(out) }

    let item = NSPasteboardItem()
    item.setString(url.absoluteString, forType: .fileURL)
    item.setString(url.lastPathComponent, forType: .string)
    let size = (try? FileManager.default.attributesOfItem(atPath: best)[.size] as? Int) ?? 0
    if isImage, size <= IMAGE_DATA_MAX_BYTES, let data = try? Data(contentsOf: url), let rep = NSBitmapImageRep(data: data) {
        if let type, type != .png, type != .tiff { item.setData(data, forType: NSPasteboard.PasteboardType(type.identifier)) }
        if let png = type == .png ? data : rep.representation(using: .png, properties: [:]) { item.setData(png, forType: .png) }
        if let tiff = rep.tiffRepresentation { item.setData(tiff, forType: .tiff) }
        out["image_size"] = [rep.pixelsWide, rep.pixelsHigh]
    }
    let pb = NSPasteboard.general
    pb.clearContents()
    out["ok"] = pb.writeObjects([item])
    return out
}
