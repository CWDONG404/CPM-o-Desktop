// 截屏：给多模态规划模型「看屏幕」用。
//
// 两种取图方式：
// - 常驻录屏流（screen.stream.start）：ScreenCaptureKit 持续采集前台窗口所在显示器（默认每秒最多 2 帧，画面不变不出新帧），
//   screenshot 直接取最新一帧再编 JPEG（同一帧编过就复用），基本没有等待；
// - 单次截图：流没开 / 前台窗口换了显示器（流正在切过去）时，退回 SCScreenshotManager 现截一张（约 100ms）。
// 坐标约定：返回 image_width/height（图片像素）与 screen_frame（该显示器在全局坐标系里的点坐标 x,y,w,h）；
// 模型按图片像素给坐标，调用方乘 scale（= 显示器点宽 / 图片宽）并加上显示器原点，得到 mouse.* 用的全局点坐标。
import AppKit
import CoreGraphics
import CoreImage
import CoreMedia
import Foundation
import ImageIO
import ScreenCaptureKit

func screenCaptureAllowed() -> Bool { CGPreflightScreenCaptureAccess() }

private func round4(_ v: Double) -> Double { (v * 10000).rounded() / 10000 }

/// 变化检测的缩略图尺寸与亮度差阈值（光标闪烁、时钟走字只动几格；切窗口、滚动会动一大片）。
private let THUMB_W = 80
private let THUMB_H = 52
private let THUMB_DIFF = 10
/// 相邻两帧变化超过这个比例算「画面在动」（光标闪烁只动一两格，不算）。
private let ACTIVITY_MIN = 0.002
/// 新帧到了多久没有更新的帧才预编码 JPEG（画面一直在动时不白编，取图时再编）。
private let ENCODE_DEBOUNCE_MS = 120

/// 缩成 THUMB_W×THUMB_H 灰度图（高质量插值 = 每格的平均亮度）。
private func thumbnail(_ image: CGImage) -> [UInt8] {
    var pixels = [UInt8](repeating: 0, count: THUMB_W * THUMB_H)
    let ok = pixels.withUnsafeMutableBytes { buf -> Bool in
        guard let ctx = CGContext(data: buf.baseAddress, width: THUMB_W, height: THUMB_H, bitsPerComponent: 8, bytesPerRow: THUMB_W,
                                  space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return false }
        ctx.interpolationQuality = .medium
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: THUMB_W, height: THUMB_H))
        return true
    }
    return ok ? pixels : []
}

/// 前台应用最大那个窗口的中心所在显示器（CGWindowList，不用枚举 SCShareableContent，几乎不花时间）；读不到就用主显示器。
func frontDisplayID() -> CGDirectDisplayID {
    guard let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier,
          let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
    else { return CGMainDisplayID() }
    for info in list {
        guard (info[kCGWindowOwnerPID as String] as? Int32) == pid,
              (info[kCGWindowLayer as String] as? Int) == 0,
              let dict = info[kCGWindowBounds as String] as? NSDictionary,
              let rect = CGRect(dictionaryRepresentation: dict), rect.width > 100
        else { continue }
        var id: CGDirectDisplayID = 0
        var count: UInt32 = 0
        if CGGetDisplaysWithPoint(CGPoint(x: rect.midX, y: rect.midY), 1, &id, &count) == .success, count > 0 { return id }
    }
    return CGMainDisplayID()
}

/// 不截本应用自己的窗口（桌宠等）：父进程，以及辅助进程所在 .app 包对应的应用。
private func ownApplications(_ content: SCShareableContent) -> [SCRunningApplication] {
    let exe = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath().path
    let appPath = exe.range(of: ".app/").map { String(exe[..<$0.lowerBound]) + ".app" }
    return content.applications.filter { app in
        if app.processID == getppid() { return true }
        if let appPath, let url = NSRunningApplication(processIdentifier: app.processID)?.bundleURL,
           url.resolvingSymlinksInPath().path == appPath { return true }
        return false
    }
}

private func makeFilter(_ content: SCShareableContent, displayID: CGDirectDisplayID) throws -> (SCContentFilter, SCDisplay) {
    guard let display = content.displays.first(where: { $0.displayID == displayID }) ?? content.displays.first else {
        throw CuaError("no_screen", "no display")
    }
    return (SCContentFilter(display: display, excludingApplications: ownApplications(content), exceptingWindows: []), display)
}

private func scaledSize(_ frame: CGRect, maxWidth: Int) -> (Int, Int) {
    let w = min(maxWidth, Int(frame.width))
    return (w, Int((CGFloat(w) * frame.height / frame.width).rounded()))
}

/// 在工作队列里同步等一个 async 调用（辅助进程的请求本来就是串行同步处理）。
private func blockOn<T>(_ timeoutMs: Int, _ what: String, _ body: @escaping () async throws -> T) throws -> T {
    let sem = DispatchSemaphore(value: 0)
    var result: Result<T, Error> = .failure(CuaError("capture_failed", "no result"))
    Task {
        do { result = .success(try await body()) } catch { result = .failure(error) }
        sem.signal()
    }
    if sem.wait(timeout: .now() + .milliseconds(timeoutMs)) == .timedOut { throw CuaError("timeout", "\(what) exceeded \(timeoutMs) ms") }
    return try result.get()
}

private func jpeg(_ image: CGImage, quality: Double) throws -> Data {
    let data = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(data, "public.jpeg" as CFString, 1, nil) else {
        throw CuaError("capture_failed", "jpeg encoder unavailable")
    }
    CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
    guard CGImageDestinationFinalize(dest) else { throw CuaError("capture_failed", "jpeg encode failed") }
    return data as Data
}

private func shotJSON(_ data: Data, base64: String? = nil, width: Int, height: Int, frame: CGRect, extra: [String: Any]) -> [String: Any] {
    var o: [String: Any] = [
        "image_base64": base64 ?? data.base64EncodedString(),
        "mime": "image/jpeg",
        "image_width": width,
        "image_height": height,
        "screen_frame": [frame.origin.x, frame.origin.y, frame.width, frame.height],
        "scale": frame.width / CGFloat(width),
        "bytes": data.count,
    ]
    for (k, v) in extra { o[k] = v }
    return o
}

// ─── 单次截图 ───

@available(macOS 14.0, *)
private func captureOnce(maxWidth: Int) throws -> (CGImage, CGRect) {
    try blockOn(3000, "screenshot") {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        let (filter, display) = try makeFilter(content, displayID: frontDisplayID())
        let cfg = SCStreamConfiguration()
        (cfg.width, cfg.height) = scaledSize(display.frame, maxWidth: maxWidth)
        cfg.showsCursor = false
        return (try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg), display.frame)
    }
}

// ─── 常驻录屏流 ───

final class ScreenStreamer: NSObject, SCStreamOutput, SCStreamDelegate {
    static let shared = ScreenStreamer()

    private let lock = NSLock()
    private let queue = DispatchQueue(label: "cua.screen.stream", qos: .userInitiated)
    private let ci = CIContext()
    private var stream: SCStream?
    private var displayID: CGDirectDisplayID = 0
    private var displayFrame: CGRect = .zero
    private var maxWidth = 1280
    private var fps = 2.0
    private var retargeting = false
    // 最新一帧（未编码）与它的 JPEG 缓存
    private var latest: CVPixelBuffer?
    private var latestAt = 0.0
    private var seq = 0
    private var cache: (seq: Int, quality: Double, data: Data, b64: String, w: Int, h: Int)?
    private var frames = 0
    /// 每帧的灰度缩略图（THUMB_W×THUMB_H，每格约 16×16 像素的平均亮度），用来比两帧之间实际变了多少格；
    /// 换流 / 切显示器时清空，查不到的 seq 一律当作「全变了」。
    private var thumbs: [(seq: Int, pixels: [UInt8])] = []
    /// 最近一次「画面在动」（相邻帧变化 > ACTIVITY_MIN）的时刻（nowMs）；等界面稳定用。
    private var lastActivityAt: Double?
    private static let maxThumbs = 600
    /// 预编码用的 JPEG 质量（跟随最近一次 screenshot 请求）
    private var preQuality = 0.6
    private var stopError: String?

    var running: Bool { locked { stream != nil } }

    /// 同步加锁（async 上下文里不能直接用 NSLock.lock）。
    private func locked<T>(_ body: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body()
    }

    func status() -> [String: Any] {
        lock.lock(); defer { lock.unlock() }
        var o: [String: Any] = ["streaming": stream != nil, "frames": frames, "fps": fps, "max_width": maxWidth]
        if stream != nil {
            o["display"] = Int(displayID)
            o["frame_age_ms"] = latest == nil ? NSNull() : round2(nowMs() - latestAt) as Any
            o["seq"] = seq
            if thumbs.count >= 2, let prev = thumbs.dropLast().last?.seq { o["last_frame_change"] = round4(changedSince(prev)) }
        }
        if let stopError { o["last_error"] = stopError }
        return o
    }

    private func configuration(_ frame: CGRect) -> SCStreamConfiguration {
        let cfg = SCStreamConfiguration()
        (cfg.width, cfg.height) = scaledSize(frame, maxWidth: maxWidth)
        cfg.minimumFrameInterval = CMTime(value: 1000, timescale: CMTimeScale(max(1, (1000 * fps).rounded())))
        cfg.pixelFormat = kCVPixelFormatType_32BGRA
        cfg.showsCursor = false
        cfg.queueDepth = 3
        return cfg
    }

    func start(maxWidth: Int, fps: Double) throws {
        stop()
        lock.lock()
        self.maxWidth = maxWidth
        self.fps = fps
        lock.unlock()
        let target = frontDisplayID()
        let (stream, frame) = try blockOn(4000, "screen.stream.start") { () -> (SCStream, CGRect) in
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            let (filter, display) = try makeFilter(content, displayID: target)
            let stream = SCStream(filter: filter, configuration: self.configuration(display.frame), delegate: self)
            try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: self.queue)
            try await stream.startCapture()
            return (stream, display.frame)
        }
        lock.lock()
        self.stream = stream
        displayID = target
        displayFrame = frame
        latest = nil
        cache = nil
        resetChanges()
        stopError = nil
        lock.unlock()
    }

    func stop() {
        lock.lock()
        let s = stream
        stream = nil
        latest = nil
        cache = nil
        lock.unlock()
        if let s { Task { try? await s.stopCapture() } }
    }

    /// 前台窗口挪到了别的显示器：后台把流切过去（这次先用单次截图顶上）。
    private func retarget(to target: CGDirectDisplayID) {
        lock.lock()
        guard let stream, !retargeting else { lock.unlock(); return }
        retargeting = true
        lock.unlock()
        Task {
            defer { self.locked { self.retargeting = false } }
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                let (filter, display) = try makeFilter(content, displayID: target)
                try await stream.updateContentFilter(filter)
                try await stream.updateConfiguration(self.configuration(display.frame))
                self.locked {
                    self.displayID = target
                    self.displayFrame = display.frame
                    self.latest = nil
                    self.cache = nil
                    self.resetChanges()
                }
            } catch {
                logErr("screen stream retarget failed: \(error)")
            }
        }
    }

    /// 调用方持锁。
    private func resetChanges() {
        thumbs.removeAll()
        lastActivityAt = nowMs()
    }

    /// 等界面稳定用：最新帧序号、距最近一次画面在动过了多久（ms；没开流返回 streaming=false）。
    func activity() -> [String: Any] {
        lock.lock(); defer { lock.unlock() }
        guard stream != nil else { return ["streaming": false] }
        var o: [String: Any] = ["streaming": true, "seq": seq]
        if let at = lastActivityAt { o["quiet_ms"] = round2(nowMs() - at) }
        return o
    }

    /// since 那帧和最新帧之间亮度明显不同（差 > THUMB_DIFF）的格子占比；since 不在缓存里 = 1。调用方持锁。
    private func changedSince(_ since: Int) -> Double {
        if since == seq { return 0 }
        guard let a = thumbs.last(where: { $0.seq == since })?.pixels, let b = thumbs.last?.pixels, a.count == b.count, !a.isEmpty else { return 1 }
        var n = 0
        for i in 0..<a.count where abs(Int(a[i]) - Int(b[i])) > THUMB_DIFF { n += 1 }
        return Double(n) / Double(a.count)
    }

    /// 取最新一帧编成 JPEG；流没开 / 还没有帧 / 显示器对不上时返回 nil（调用方退回单次截图）。
    /// since + reuseBelow：从 since 那帧到现在累计变化不超过 reuseBelow（光标闪烁、时钟走字这类）时，
    /// 只回 unchanged（调用方沿用 since 那张图，字节不变 → 模型那边的前缀缓存能命中）。
    func grab(quality: Double, since: Int? = nil, reuseBelow: Double = 0) throws -> [String: Any]? {
        let front = frontDisplayID()
        lock.lock()
        guard stream != nil, let pb = latest else { lock.unlock(); return nil }
        if front != displayID { lock.unlock(); retarget(to: front); return nil }
        let frame = displayFrame
        let age = round2(nowMs() - latestAt)
        let changed = since.map { changedSince($0) }
        if let since, let changed, changed <= reuseBelow {
            lock.unlock()
            return ["unchanged": true, "seq": since, "changed_fraction": round4(changed), "source": "stream"]
        }
        var extra: [String: Any] = ["source": "stream", "frame_age_ms": age, "seq": seq]
        if let changed { extra["changed_fraction"] = round4(changed) }
        if let c = cache, c.seq == seq, c.quality == quality {
            lock.unlock()
            extra["cached"] = true
            return shotJSON(c.data, base64: c.b64, width: c.w, height: c.h, frame: frame, extra: extra)
        }
        let mySeq = seq
        preQuality = quality
        lock.unlock()
        let image = CIImage(cvPixelBuffer: pb)
        guard let cg = ci.createCGImage(image, from: image.extent) else { throw CuaError("capture_failed", "frame convert failed") }
        let data = try jpeg(cg, quality: quality)
        let b64 = data.base64EncodedString()
        lock.lock()
        if mySeq == seq { cache = (mySeq, quality, data, b64, cg.width, cg.height) }
        lock.unlock()
        return shotJSON(data, base64: b64, width: cg.width, height: cg.height, frame: frame, extra: extra)
    }

    // SCStreamOutput：只收完整的新帧（画面没变时系统发 idle 帧，不带图，最新帧照旧有效）
    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen,
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let raw = attachments.first?[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete,
              let pb = CMSampleBufferGetImageBuffer(sampleBuffer)
        else { return }
        lock.lock()
        latest = pb
        latestAt = nowMs()
        seq += 1
        frames += 1
        let mySeq = seq
        let quality = preQuality
        lock.unlock()
        // 每帧做缩略图（判断画面变了多少、是否还在动）
        let image = CIImage(cvPixelBuffer: pb)
        guard let cg = ci.createCGImage(image, from: image.extent) else { return }
        let small = thumbnail(cg)
        lock.lock()
        if !small.isEmpty {
            let delta = thumbs.last.map { prev -> Double in
                guard prev.pixels.count == small.count else { return 1 }
                var n = 0
                for i in 0..<small.count where abs(Int(prev.pixels[i]) - Int(small[i])) > THUMB_DIFF { n += 1 }
                return Double(n) / Double(small.count)
            } ?? 1
            if delta > ACTIVITY_MIN { lastActivityAt = nowMs() }
            thumbs.append((mySeq, small))
            if thumbs.count > ScreenStreamer.maxThumbs { thumbs.removeFirst(thumbs.count - ScreenStreamer.maxThumbs) }
        }
        lock.unlock()
        // 画面停下来（ENCODE_DEBOUNCE_MS 内没有更新的帧）才预编码 JPEG，取图时直接返回；一直在动就留到取图时再编
        queue.asyncAfter(deadline: .now() + .milliseconds(ENCODE_DEBOUNCE_MS)) { [weak self] in
            guard let self else { return }
            guard self.locked({ self.seq == mySeq && self.cache?.seq != mySeq }) else { return }
            guard let data = try? jpeg(cg, quality: quality) else { return }
            let b64 = data.base64EncodedString()
            self.locked {
                if mySeq == self.seq { self.cache = (mySeq, quality, data, b64, cg.width, cg.height) }
            }
        }
    }

    // SCStreamDelegate：系统停了流（权限被收回、显示器拔掉等）
    func stream(_ stream: SCStream, didStopWithError error: Error) {
        logErr("screen stream stopped: \(error)")
        lock.lock()
        if self.stream === stream {
            self.stream = nil
            latest = nil
            cache = nil
        }
        stopError = String(describing: error)
        lock.unlock()
    }
}

// ─── ops ───

private func requireScreenRecording() throws {
    guard screenCaptureAllowed() else {
        throw CuaError("no_screen_recording", "screen recording permission not granted (System Settings → Privacy & Security → Screen Recording)")
    }
}

func opScreenshot(_ ctx: Ctx) throws -> Any {
    try requireScreenRecording()
    let maxWidth = max(320, min(try ctx.int("max_width", 1280), 2560))
    let quality = max(0.2, min(try ctx.num("quality") ?? 0.6, 0.95))
    // 默认优先取录屏流的最新帧；fresh=true 强制现截
    let since = try ctx.num("since_seq").map { Int($0) }
    let reuseBelow = max(0, min(try ctx.num("reuse_below") ?? 0, 1))
    if !(try ctx.bool("fresh", false)), let shot = try ScreenStreamer.shared.grab(quality: quality, since: since, reuseBelow: reuseBelow) { return shot }
    guard #available(macOS 14.0, *) else { throw CuaError("unsupported", "screenshot needs macOS 14+") }
    let (img, frame) = try captureOnce(maxWidth: maxWidth)
    return shotJSON(try jpeg(img, quality: quality), width: img.width, height: img.height, frame: frame,
                    extra: ["source": ScreenStreamer.shared.running ? "oneshot_fallback" : "oneshot"])
}

func opScreenStreamStart(_ ctx: Ctx) throws -> Any {
    try requireScreenRecording()
    let maxWidth = max(320, min(try ctx.int("max_width", 1280), 2560))
    let fps = max(0.5, min(try ctx.num("fps") ?? 2, 10))
    // 录屏只读屏幕、不动桌面，dry 下照常开（与 screenshot 一致）
    try ScreenStreamer.shared.start(maxWidth: maxWidth, fps: fps)
    return ScreenStreamer.shared.status()
}

func opScreenStreamStop(_ ctx: Ctx) throws -> Any {
    ScreenStreamer.shared.stop()
    return ScreenStreamer.shared.status()
}

func opScreenStreamStatus(_ ctx: Ctx) throws -> Any { ScreenStreamer.shared.status() }

/// 等界面稳定：调用方轮询它，看画面多久没动了（不在辅助进程里阻塞，别的请求照常处理）。
func opScreenActivity(_ ctx: Ctx) throws -> Any { ScreenStreamer.shared.activity() }
