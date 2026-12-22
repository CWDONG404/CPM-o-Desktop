//! 调试构建专用的自测钩子（release 不编译进包）：验证「编辑」菜单能把 ⌘A/⌘C/⌘V 送进 WKWebView。
//!
//! 为什么需要：macOS 上没有 Edit 菜单时，WKWebView 里的复制粘贴全部失效——这类问题只有真按键才暴露，
//! 而本机没有「辅助功能」授权，System Events 模拟按键不可用。这里在进程内合成 ⌘ 键事件，
//! 走和真按键同一条路：NSApp.mainMenu performKeyEquivalent → 菜单项 → 第一响应者（WKWebView）。
//!
//! 用法：`CPM_DESKTOP_SELFTEST_EDIT=1`，sidecar 用 dev/fake-sidecar.mjs（页面里有 #copy-src / #paste-dst）。
//! 结果写进 desktop.log：`[selftest] 编辑菜单 …`。会临时占用系统剪贴板，结束后恢复原来的文本。
//!
//! 另有 WebKit 截图：`CPM_DESKTOP_SNAPSHOT_DIR=<目录>` 时每次页面加载完成、每次切错误态都存一张 PNG。
//! 错误态自测（见 after_failure）：`CPM_DESKTOP_SELFTEST_CLICK` / `_RETRY` / `_QUIT`；
//! `CPM_DESKTOP_SELFTEST_NO_OPEN=1` 时壳的所有 `open`（浏览器 / Finder / 下载页）只记日志不真打开。
//!
//! 外观（液态玻璃）自测，结果都写进 desktop.log 的 `[selftest]` 行（见文件末尾「外观」一节）：
//!   `CPM_DESKTOP_SELFTEST_APPEARANCE=1`   每次外观重算后断言原生层（材质视图 tag / 在 WKWebView 之下 / 铺满、
//!                                          isOpaque、drawsBackground、标题栏、窗口外观 Aqua / DarkAqua、原生玻璃开关、
//!                                          与原貌逐项一致、文档开始脚本恰好一条），
//!                                          并读页面里的 window.__CPM_SHELL_APPEARANCE__ 与壳的状态比对（每次页面加载完成也比一次）；
//!                                          页面有 window.__nativeProbe（假 sidecar 页面）时还比「页面样式表是不是按当前原生玻璃开关解析的」
//!   `CPM_DESKTOP_SELFTEST_NATIVE_GLASS=0` （appearance.rs）当作本机没有原生玻璃开关（快速来回切换的场景用：不切开关就不重载页面）
//!   `CPM_DESKTOP_SELFTEST_IPC=1`          sidecar 页面（http://127.0.0.1:<端口>）上探 Tauri IPC / ACL / drag.js 能不能用
//!   `CPM_DESKTOP_SELFTEST_RESIZE=1`       页面就绪后连续改窗口尺寸（和假 sidecar 的外观来回切换同时进行）
//!   `CPM_DESKTOP_SELFTEST_RT_FLIP_MS=<ms>` 页面就绪 ms 后翻转「减少透明度」（调试覆盖值）并发系统通知，走和系统设置变化同一条路
//!   `CPM_DESKTOP_SELFTEST_RELOAD_MS=<ms>`  页面就绪 ms 后重新加载一次（验证页面加载完成后的状态重放）
//!
//! 首击自测（`CPM_DESKTOP_SELFTEST_FIRST_CLICK=1`，见文件末尾「首击」一节）：主窗口不是 key window 时（刚用过桌宠 / 别的 App），
//! 点一下界面里的按钮，这一下要直接生效（acceptFirstMouse），不能只把窗口激活、要再点一次。

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use objc2::rc::Retained;
use objc2::runtime::{AnyClass, NSObjectProtocol};
use objc2::MainThreadMarker;
use objc2_app_kit::{
    NSApplication, NSEvent, NSEventModifierFlags, NSEventType, NSPasteboard, NSPasteboardTypeString, NSView, NSWindowTitleVisibility,
};
use objc2_foundation::{NSPoint, NSString};
use tauri::{LogicalSize, Manager, Url, WebviewWindow, Wry};

use crate::appearance::{self, platform as mac, Material, PageState, DOC_START_MARKER};

static STARTED: AtomicBool = AtomicBool::new(false);
static CLICKED: AtomicBool = AtomicBool::new(false);
static RETRIES: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
static FAIL_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// 错误态界面的摘要（断言用）：标题、kind、各按钮状态（hidden / disabled / enabled）、提示与原因开头。
const PROBE_JS: &str = r#"(function(){
  function st(id){var e=document.getElementById(id);if(!e)return 'missing';
    if(e.classList.contains('hidden')||getComputedStyle(e).display==='none')return 'hidden';
    return e.disabled?'disabled':'enabled';}
  var hint=document.getElementById('hint');
  return JSON.stringify({kind:document.body.getAttribute('data-kind'),title:document.getElementById('fail-title').textContent,
    retry:st('retry'),retryText:document.getElementById('retry').textContent,download:st('open-download'),logs:st('open-logs'),
    primary:[].map.call(document.querySelectorAll('.actions button.primary:not(.hidden)'),function(b){return b.id;}),
    hint:hint&&!hint.classList.contains('hidden')?hint.textContent:'',why:document.getElementById('why').textContent.slice(0,160)});
})()"#;

/// 启动页进入错误态之后（每一代 sidecar 只触发一次）：存一张截图，2.5 秒后把错误态界面摘要写进日志，然后按环境变量：
/// - `CPM_DESKTOP_SELFTEST_CLICK=<按钮 id>`：点一次该按钮（如 open-download、open-logs；只点一次）；
/// - `CPM_DESKTOP_SELFTEST_RETRY=<N>`：最多点 N 次「重试/重启」（走真实的 IPC + capability；`1` = 点一次）。
///   按钮被禁用（退避中）或隐藏（安装包不完整）时不点，改为绕过按钮直接 invoke desktop_retry，验证壳侧同样拒绝；
/// - 没有可点的重试且 `CPM_DESKTOP_SELFTEST_QUIT` 非空：关窗口退出。
pub fn after_failure(app: &tauri::AppHandle) {
    let shell = app.state::<super::ShellState>().inner().clone();
    let gen = super::lock(&shell.inner).generation;
    if FAIL_GEN.swap(gen, Ordering::SeqCst) == gen {
        return;
    }
    snapshot_later(app, "fail", 800);
    let click = std::env::var("CPM_DESKTOP_SELFTEST_CLICK").ok().filter(|c| !c.is_empty());
    let retry_budget: u32 = std::env::var("CPM_DESKTOP_SELFTEST_RETRY").ok().and_then(|v| v.parse().ok()).unwrap_or(0);
    let quit = std::env::var_os("CPM_DESKTOP_SELFTEST_QUIT").is_some();
    let app = app.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(2500));
        let Some(w) = app.get_webview_window("main") else { return };
        let log = |line: &str| shell.log.write("selftest", line);
        let state: String = serde_json::from_str(&js(&w, PROBE_JS)).unwrap_or_default();
        log(&format!("错误态界面 {state}"));
        if let Some(id) = click.filter(|_| !CLICKED.swap(true, Ordering::SeqCst)) {
            log(&format!("点击启动页上的 #{id}"));
            let _ = js(&w, &format!("(function(){{var b=document.getElementById({id:?});if(b)b.click();return !!b;}})()"));
            thread::sleep(Duration::from_millis(800));
        }
        if RETRIES.load(Ordering::SeqCst) < retry_budget {
            let usable = js(&w, "(function(){var b=document.getElementById('retry');return !b.disabled&&!b.classList.contains('hidden');})()");
            if usable == "true" {
                RETRIES.fetch_add(1, Ordering::SeqCst);
                log("点击启动页上的「重试/重启」按钮");
                let _ = w.eval("document.getElementById('retry').click()");
                return;
            }
            log("「重试/重启」按钮不可用（退避中或已隐藏），不点；改为绕过按钮直接 invoke desktop_retry");
            let _ = w.eval("window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke('desktop_retry', {})");
            thread::sleep(Duration::from_millis(1200));
        }
        if quit {
            log("错误态下关闭窗口");
            let w2 = w.clone();
            let _ = on_main(&w, move |_| w2.close());
        }
    });
}

pub fn on_page_load(w: &WebviewWindow<Wry>, url: &Url) {
    snapshot_later(w.app_handle(), if url.scheme() == "tauri" { "splash" } else { "page" }, 1200);
    if url.scheme() == "http" {
        snapshot_later(w.app_handle(), "page-6s", 6000);
    }
    appearance_on_page_load(w, url);
    if url.scheme() != "http" {
        return;
    }
    let edit = std::env::var_os("CPM_DESKTOP_SELFTEST_EDIT").is_some();
    // 菜单项自测：CPM_DESKTOP_SELFTEST_MENU=about|check-update|reload|…（走与点菜单相同的处理函数）
    let menu = std::env::var("CPM_DESKTOP_SELFTEST_MENU").ok().filter(|m| !m.is_empty());
    // 退出路径自测：close = 点窗口关闭按钮，cmd-w / cmd-q = 走菜单快捷键
    // CPM_DESKTOP_SELFTEST_QUIT_ON=fail：只在错误态下退出（测「就绪后崩溃 → 重启」时页面就绪不能先把窗口关了）
    let quit = std::env::var("CPM_DESKTOP_SELFTEST_QUIT")
        .ok()
        .filter(|q| !q.is_empty())
        .filter(|_| std::env::var("CPM_DESKTOP_SELFTEST_QUIT_ON").map_or(true, |v| v != "fail"));
    if (!edit && menu.is_none() && quit.is_none()) || STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    let w = w.clone();
    thread::spawn(move || {
        let log = |line: &str| w.app_handle().state::<super::ShellState>().log.write("selftest", line);
        if edit {
            let report = run(&w);
            log(&report);
            let _ = w.eval(format!(
                "window.__selftestDone && window.__selftestDone({})",
                serde_json::to_string(&report).unwrap_or_default()
            ));
        }
        if let Some(m) = menu {
            thread::sleep(Duration::from_millis(2000));
            log(&format!("触发菜单：{m}"));
            let app = w.app_handle().clone();
            let id = m.clone();
            let _ = on_main(&w, move |_| super::on_menu(&app, &id));
            thread::sleep(Duration::from_millis(1500));
            log(&format!("菜单 {m} 之后主窗口地址：{}", w.url().map(|u| u.to_string()).unwrap_or_default()));
        }
        if let Some(q) = quit {
            let delay = std::env::var("CPM_DESKTOP_SELFTEST_QUIT_DELAY_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(1500);
            thread::sleep(Duration::from_millis(delay));
            log(&format!("触发退出：{q}"));
            match q.as_str() {
                "close" => {
                    let w2 = w.clone();
                    let _ = on_main(&w, move |_| w2.close());
                }
                "cmd-w" => {
                    let active = bring_to_front(&w);
                    let claimed = on_main(&w, |mtm| command_key(mtm, "w", 13)).unwrap_or(false);
                    log(&format!("⌘W 认领={claimed}"));
                    if !active {
                        // 不在前台时 performClose: 找不到 key window，窗口关不掉——改走 close()，免得测试挂住
                        thread::sleep(Duration::from_millis(800));
                        log("App 不在前台，⌘W 送不到窗口，改用 close() 退出（⌘W 的实际关窗未验证）");
                        let w2 = w.clone();
                        let _ = on_main(&w, move |_| w2.close());
                    }
                }
                "cmd-q" => {
                    let _ = bring_to_front(&w);
                    log(&format!("⌘Q 已投递={}", on_main(&w, |mtm| post_command_key(mtm, "q", 12)).unwrap_or(false)));
                }
                other => log(&format!("未知的 CPM_DESKTOP_SELFTEST_QUIT={other}")),
            }
        }
    });
}

fn on_main<T: Send + 'static>(w: &WebviewWindow<Wry>, f: impl FnOnce(MainThreadMarker) -> T + Send + 'static) -> Option<T> {
    let (tx, rx) = mpsc::channel();
    let _ = w.app_handle().run_on_main_thread(move || {
        if let Some(mtm) = MainThreadMarker::new() {
            let _ = tx.send(f(mtm));
        }
    });
    rx.recv_timeout(Duration::from_secs(5)).ok()
}

fn js(w: &WebviewWindow<Wry>, code: &str) -> String {
    let (tx, rx) = mpsc::channel();
    let _ = w.eval_with_callback(code, move |res: String| {
        let _ = tx.send(res);
    });
    rx.recv_timeout(Duration::from_secs(5)).unwrap_or_else(|_| "<超时>".into())
}

fn command_event(app: &NSApplication, ch: &str, key_code: u16) -> Option<objc2::rc::Retained<NSEvent>> {
    let window_number = app.keyWindow().map(|w| w.windowNumber()).unwrap_or(0);
    let chars = NSString::from_str(ch);
    NSEvent::keyEventWithType_location_modifierFlags_timestamp_windowNumber_context_characters_charactersIgnoringModifiers_isARepeat_keyCode(
        NSEventType::KeyDown,
        NSPoint::new(0.0, 0.0),
        NSEventModifierFlags::Command,
        0.0,
        window_number,
        None,
        &chars,
        &chars,
        false,
        key_code,
    )
}

/// 合成一次 ⌘<键> 并直接交给主菜单处理；返回菜单是否认领了这个快捷键。
fn command_key(mtm: MainThreadMarker, ch: &str, key_code: u16) -> bool {
    let app = NSApplication::sharedApplication(mtm);
    let Some(menu) = app.mainMenu() else { return false };
    let Some(event) = command_event(&app, ch, key_code) else { return false };
    menu.performKeyEquivalent(&event)
}

/// 合成一次 ⌘<键> 投进应用事件队列，由 AppKit 像真按键一样分发。
/// ⌘Q 必须走这条：在 run_on_main_thread 回调里同步触发 terminate: 会让 tao 的事件处理器重入死锁
/// （真按键不在回调里，没有这个问题）。
fn post_command_key(mtm: MainThreadMarker, ch: &str, key_code: u16) -> bool {
    let app = NSApplication::sharedApplication(mtm);
    let Some(event) = command_event(&app, ch, key_code) else { return false };
    app.postEvent_atStart(&event, false);
    true
}

fn pasteboard_get() -> Option<String> {
    let pb = NSPasteboard::generalPasteboard();
    unsafe { pb.stringForType(NSPasteboardTypeString) }.map(|s| s.to_string())
}

fn pasteboard_set(text: &str) {
    let pb = NSPasteboard::generalPasteboard();
    pb.clearContents();
    let _ = unsafe { pb.setString_forType(&NSString::from_str(text), NSPasteboardTypeString) };
}

/// 尽量把 App 拉到前台（窗口成为 key window，WKWebView 才是第一响应者）。
/// macOS 14+ 是「协作式激活」：别的 App 正在被人使用时，后台进程抢不到前台——返回 false 时
/// 按键类自测只能验证「菜单认领了快捷键」，验证不了动作真的送进了网页。
fn bring_to_front(w: &WebviewWindow<Wry>) -> bool {
    for _ in 0..5 {
        let _ = on_main(w, |mtm| {
            #[allow(deprecated)]
            NSApplication::sharedApplication(mtm).activateIgnoringOtherApps(true);
        });
        let _ = w.show();
        let _ = w.set_focus();
        thread::sleep(Duration::from_millis(300));
        if on_main(w, |mtm| NSApplication::sharedApplication(mtm).isActive()).unwrap_or(false) {
            return true;
        }
    }
    false
}

fn run(w: &WebviewWindow<Wry>) -> String {
    thread::sleep(Duration::from_millis(1500));
    let saved = on_main(w, |_| pasteboard_get()).flatten();
    let active = bring_to_front(w);

    // 1) ⌘A + ⌘C：复制 #copy-src 的内容（只有假 sidecar 的页面有这两个元素）
    let expected = js(w, "(function(){var t=document.getElementById('copy-src');if(!t)return '';t.focus();t.setSelectionRange(0,0);return t.value;})()");
    let expected: String = serde_json::from_str(&expected).unwrap_or_default();
    if expected.is_empty() {
        return "编辑菜单自测跳过：当前页面没有 #copy-src / #paste-dst（只在 dev/fake-sidecar.mjs 的页面上跑）".into();
    }
    let _ = on_main(w, |_| pasteboard_set("selftest-placeholder"));
    let claimed_a = on_main(w, |mtm| command_key(mtm, "a", 0)).unwrap_or(false);
    thread::sleep(Duration::from_millis(200));
    let claimed_c = on_main(w, |mtm| command_key(mtm, "c", 8)).unwrap_or(false);
    thread::sleep(Duration::from_millis(400));
    let copied = on_main(w, |_| pasteboard_get()).flatten().unwrap_or_default();
    let copy_ok = !expected.is_empty() && copied == expected;

    // 2) ⌘V：粘进空的 #paste-dst
    let _ = js(w, "(function(){var i=document.getElementById('paste-dst');i.value='';i.focus();return true;})()");
    thread::sleep(Duration::from_millis(200));
    let claimed_v = on_main(w, |mtm| command_key(mtm, "v", 9)).unwrap_or(false);
    thread::sleep(Duration::from_millis(400));
    let pasted = js(w, "document.getElementById('paste-dst').value");
    let pasted: String = serde_json::from_str(&pasted).unwrap_or_default();
    let paste_ok = !expected.is_empty() && pasted == expected;

    if let Some(s) = saved {
        let _ = on_main(w, move |_| pasteboard_set(&s));
    }
    if !(active || (copy_ok && paste_ok)) {
        return format!(
            "编辑菜单 ⌘A 认领={claimed_a} ⌘C 认领={claimed_c} ⌘V 认领={claimed_v}；App 不在前台（macOS 协作式激活拒绝抢焦点，多半有人正在用别的 App），复制粘贴的实际效果未验证"
        );
    }
    format!(
        "编辑菜单 ⌘A 认领={claimed_a} ⌘C 认领={claimed_c} ⌘V 认领={claimed_v}；复制={}（剪贴板={copied:?}）粘贴={}（输入框={pasted:?}）",
        if copy_ok { "ok" } else { "失败" },
        if paste_ok { "ok" } else { "失败" }
    )
}

// ─── WebKit 截图（CPM_DESKTOP_SNAPSHOT_DIR=<目录>） ─────────────────────
//
// 本机的自动化进程没有「屏幕录制」授权，screencapture 拿不到窗口像素；这里直接让 WKWebView
// 把当前页面渲染成 PNG（和窗口里看到的是同一个 WebKit 渲染结果，只是不含窗口标题栏）。

static SNAP_SEQ: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

pub fn snapshot_later(app: &tauri::AppHandle, label: &str, delay_ms: u64) {
    let Some(dir) = std::env::var_os("CPM_DESKTOP_SNAPSHOT_DIR").map(std::path::PathBuf::from) else {
        return;
    };
    let app = app.clone();
    let label = label.to_string();
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(delay_ms));
        let Some(w) = app.get_webview_window("main") else { return };
        let n = SNAP_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join(format!("{n:02}-{label}.png"));
        let log_app = app.clone();
        let _ = w.with_webview(move |pv| {
            let wk = pv.inner() as *const objc2_web_kit::WKWebView;
            if wk.is_null() {
                return;
            }
            let block = block2::RcBlock::new(move |img: *mut objc2_app_kit::NSImage, _err: *mut objc2_foundation::NSError| {
                if img.is_null() {
                    return;
                }
                let img = unsafe { &*img };
                let png = img
                    .TIFFRepresentation()
                    .and_then(|tiff| objc2_app_kit::NSBitmapImageRep::imageRepWithData(&tiff))
                    .and_then(|rep| unsafe {
                        rep.representationUsingType_properties(
                            objc2_app_kit::NSBitmapImageFileType::PNG,
                            &objc2_foundation::NSDictionary::new(),
                        )
                    });
                if let Some(png) = png {
                    let ok = std::fs::write(&path, png.to_vec()).is_ok();
                    log_app
                        .state::<super::ShellState>()
                        .log
                        .write("selftest", &format!("截图 {} {}", path.display(), if ok { "已写" } else { "写入失败" }));
                }
            });
            unsafe { (*wk).takeSnapshotWithConfiguration_completionHandler(None, &block) };
        });
    });
}

// ─── 外观（液态玻璃） ─────────────────────────────────────────────────

static PAGE_LOADED: AtomicBool = AtomicBool::new(false);
static CHECKS: AtomicUsize = AtomicUsize::new(0);
static FIRST_HTTP_LOAD: AtomicBool = AtomicBool::new(false);
static IPC_PROBED: AtomicBool = AtomicBool::new(false);
static SCRIPT_BASELINE: AtomicUsize = AtomicUsize::new(0);

fn appearance_enabled() -> bool {
    std::env::var_os("CPM_DESKTOP_SELFTEST_APPEARANCE").is_some()
}

fn env_ms(key: &str) -> Option<u64> {
    std::env::var(key).ok().and_then(|v| v.parse().ok())
}

fn slog(w: &WebviewWindow<Wry>, line: &str) {
    w.app_handle().state::<super::ShellState>().log.write("selftest", line);
}

/// 页面加载事件（Started = false / Finished = true）：页面断言只在文档加载完成后读。
pub fn on_page_event(finished: bool) {
    PAGE_LOADED.store(finished, Ordering::SeqCst);
}

/// 每次外观重算之后（主线程）：原生层同步断言，页面状态稍后在后台线程读。
pub fn after_appearance(w: &WebviewWindow<Wry>, state: PageState) {
    if !appearance_enabled() {
        return;
    }
    let n = CHECKS.fetch_add(1, Ordering::SeqCst) + 1;
    let cap = w.app_handle().state::<super::ShellState>().appearance.capability();
    match native_check(w, state, cap.titlebar_overlay) {
        Ok(summary) => slog(w, &format!("外观断言 ok #{n}（原生）：{summary}")),
        Err(why) => slog(w, &format!("外观断言失败 #{n}（原生）：{why}")),
    }
    check_page_later(w.clone(), format!("#{n}（页面）"), 250);
}

/// 原生层：content view 的直接子视图（从后往前）里，材质视图有且只有一个、在 WKWebView 下面、铺满；
/// 窗口 / WKWebView / 标题栏与期望一致；上了材质时窗口外观 = 配色明暗（Aqua / DarkAqua）；原生玻璃开关与状态一致（标准档必须关）；
/// 没有材质时与第一次进 glass 前的原貌逐项一致；文档开始脚本恰好一条且与状态一致。
fn native_check(w: &WebviewWindow<Wry>, state: PageState, overlay_capable: bool) -> Result<String, String> {
    mac::with_views(w, move |win, wk, ctl, _| {
        let mut bad: Vec<String> = Vec::new();
        let Some(content) = win.contentView() else { return Err("窗口没有 content view".to_string()) };
        let subs: Vec<Retained<NSView>> = content.subviews().iter().collect();
        let wk_ptr = wk as *const _ as *const std::ffi::c_void;
        let wk_idx = subs.iter().position(|v| Retained::as_ptr(v) as *const std::ffi::c_void == wk_ptr);
        let names: Vec<String> = subs
            .iter()
            .map(|v| format!("{}#{}", v.class().name().to_string_lossy(), v.tag()))
            .collect();
        let idx_of = |tag: isize| -> Vec<usize> { subs.iter().enumerate().filter(|(_, v)| v.tag() == tag).map(|(i, _)| i).collect() };
        let glass = idx_of(mac::GLASS_VIEW_TAG);
        let vib = idx_of(mac::VIBRANCY_VIEW_TAG);
        if wk_idx.is_none() {
            bad.push("WKWebView 不在 content view 的直接子视图里（被挪走了？）".into());
        }
        let bounds = content.bounds();
        let check_material = |bad: &mut Vec<String>, idx: &[usize], class: &str, tag: isize| {
            if idx.len() != 1 {
                bad.push(format!("{class}(tag {tag}) 有 {} 个，应为 1", idx.len()));
                return;
            }
            let v = &subs[idx[0]];
            if let Some(cls) = AnyClass::get(&std::ffi::CString::new(class).unwrap()) {
                if !v.isKindOfClass(cls) {
                    bad.push(format!("tag {tag} 的视图不是 {class}（是 {}）", v.class().name().to_string_lossy()));
                }
            }
            if let Some(wi) = wk_idx {
                if idx[0] >= wi {
                    bad.push(format!("{class} 在 WKWebView 之上（{} ≥ {wi}）", idx[0]));
                }
            }
            let f = v.frame();
            if (f.size.width - bounds.size.width).abs() > 0.5 || (f.size.height - bounds.size.height).abs() > 0.5 || f.origin.x.abs() > 0.5 || f.origin.y.abs() > 0.5 {
                bad.push(format!("{class} 没铺满：{:?} vs content {:?}", f, bounds));
            }
        };
        match state.material {
            Material::LiquidGlass => {
                check_material(&mut bad, &glass, "NSGlassEffectView", mac::GLASS_VIEW_TAG);
                if !vib.is_empty() {
                    bad.push("liquid-glass 时不该有 NSVisualEffectView".into());
                }
            }
            Material::Vibrancy => {
                check_material(&mut bad, &vib, "NSVisualEffectView", mac::VIBRANCY_VIEW_TAG);
                if !glass.is_empty() {
                    bad.push("vibrancy 时不该有 NSGlassEffectView".into());
                }
            }
            _ => {
                if !glass.is_empty() || !vib.is_empty() {
                    bad.push(format!("没有材质时仍有材质视图（glass {} 个，vibrancy {} 个）", glass.len(), vib.len()));
                }
            }
        }
        let on = state.material != Material::None;
        if win.isOpaque() == on {
            bad.push(format!("isOpaque={}，应为 {}", win.isOpaque(), !on));
        }
        if mac::draws_background(wk) == on {
            bad.push(format!("WKWebView drawsBackground={}，应为 {}", mac::draws_background(wk), !on));
        }
        let overlay = on && overlay_capable;
        let hidden = win.titleVisibility() == NSWindowTitleVisibility::Hidden;
        if overlay && (!win.titlebarAppearsTransparent() || !hidden) {
            bad.push(format!("overlay 标题栏没生效（titlebarAppearsTransparent={} 标题隐藏={hidden}）", win.titlebarAppearsTransparent()));
        }
        if !on {
            if let Some(m) = mac::original_mismatches(win, wk) {
                bad.extend(m.into_iter().map(|x| format!("与原貌不一致：{x}")));
            }
        }
        // 窗口明暗：上了材质时跟配色（没上材质时由上面的「与原貌逐项一致」管，标准档原来跟随系统就还是跟随系统）
        let window_look = mac::window_appearance_name(win);
        if on {
            let want = mac::appearance_name_for(state.scheme);
            if window_look.as_deref() != Some(want.as_str()) {
                bad.push(format!("窗口外观={window_look:?}，应为 {want}（配色 {}）", state.scheme.as_str()));
            }
        }
        // 原生玻璃开关：与状态一致；标准档（含减少透明度时）必须关——开着标准档就不再与原来逐像素一致
        let spi = mac::native_glass_on(wk);
        if spi.unwrap_or(false) != state.native_glass {
            bad.push(format!("原生玻璃开关={spi:?}，状态里是 {}", state.native_glass));
        }
        if spi == Some(true) && (state.theme == appearance::Theme::Standard || state.reduce_transparency) {
            bad.push("标准档 / 减少透明度时原生玻璃开关仍开着".into());
        }
        if spi == Some(true) && !on {
            bad.push("没上材质（窗口外观是原貌）时原生玻璃开关仍开着".into());
        }
        // 文档开始脚本：恰好一条自己的，内容 = 当前状态；脚本总数不增不减（没吃掉 Tauri 的初始化脚本）
        let marker = NSString::from_str(DOC_START_MARKER);
        // SAFETY: 公开 API，主线程
        let scripts = unsafe { ctl.userScripts() };
        let total = scripts.len();
        let ours: Vec<String> = scripts
            .iter()
            .filter_map(|sc| {
                // SAFETY: 同上
                let src = unsafe { sc.source() };
                src.hasPrefix(&marker).then(|| src.to_string())
            })
            .collect();
        if ours.len() != 1 {
            bad.push(format!("文档开始脚本 {} 条，应为 1", ours.len()));
        } else if ours[0] != state.doc_start_js() {
            bad.push(format!("文档开始脚本与状态不符：{}", ours[0]));
        }
        let base = SCRIPT_BASELINE.load(Ordering::SeqCst);
        if base == 0 {
            SCRIPT_BASELINE.store(total, Ordering::SeqCst);
        } else if base != total {
            bad.push(format!("userScripts 数量从 {base} 变成了 {total}"));
        }
        let summary = format!(
            "material={} 子视图=[{}] WKWebView@{} isOpaque={} drawsBackground={} titlebarTransparent={} 标题隐藏={hidden} inset={} \
             窗口外观={} 原生玻璃={} userScripts={total}",
            state.material.as_str(),
            names.join(", "),
            wk_idx.map(|i| i.to_string()).unwrap_or_else(|| "-".into()),
            win.isOpaque(),
            mac::draws_background(wk),
            win.titlebarAppearsTransparent(),
            state.titlebar_inset,
            window_look.as_deref().unwrap_or("跟随系统"),
            spi.map_or("不可用".to_string(), |v| v.to_string()),
        );
        if bad.is_empty() {
            Ok(summary)
        } else {
            Err(format!("{}；{summary}", bad.join("；")))
        }
    })
    .unwrap_or_else(|| Err("拿不到 NSWindow / WKWebView".to_string()))
}

/// 页面断言：读页面里的 window.__CPM_SHELL_APPEARANCE__（以及假 sidecar 页面记下的最后一次事件 detail），与壳最近发出的状态比对；
/// 页面有 window.__nativeProbe()（假 sidecar 页面：它自己的 <style> 里写了 -apple-visual-effect）时，还比「这份文档的样式表是不是
/// 按当前原生玻璃开关解析的」——开关切了而页面没重新加载，这一项就对不上。
/// 状态在读的过程中又变了（来回切换很快）就重读，最多几次；检查期间状态被后续切换取代（每切一次原生玻璃开关都会重新加载页面）
/// 时这次检查「让位」给后面的检查、不算失败——最后一次切换之后的检查必须通过。
fn check_page_later(w: WebviewWindow<Wry>, label: String, delay_ms: u64) {
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(delay_ms));
        let shell = w.app_handle().state::<super::ShellState>().inner().clone();
        let Some(first) = shell.appearance.published() else { return };
        let toggles_at_start = shell.appearance.native_toggles();
        let mut last = String::new();
        for _ in 0..8 {
            let Some(expect) = shell.appearance.published() else { return };
            if !PAGE_LOADED.load(Ordering::SeqCst) {
                thread::sleep(Duration::from_millis(300));
                continue;
            }
            let raw = js(
                &w,
                "JSON.stringify({g:window.__CPM_SHELL_APPEARANCE__===undefined?null:window.__CPM_SHELL_APPEARANCE__,e:window.__fakeShellEvent===undefined?null:window.__fakeShellEvent,n:typeof window.__nativeProbe==='function'?window.__nativeProbe():null,href:location.href})",
            );
            let text: String = serde_json::from_str(&raw).unwrap_or_default();
            let v: serde_json::Value = serde_json::from_str(&text).unwrap_or_default();
            let want: serde_json::Value = serde_json::from_str(&expect.json()).unwrap_or_default();
            let event_ok = v["e"].is_null() || v["e"] == want;
            let native_ok = v["n"].is_null() || v["n"].as_bool() == Some(expect.native_glass);
            if v["g"] == want && event_ok && native_ok && shell.appearance.published() == Some(expect) {
                let event = if v["e"].is_null() { "" } else { "，事件 detail 一致" };
                let native = match v["n"].as_bool() {
                    Some(true) => "，样式表按原生玻璃开关（开）解析",
                    Some(false) => "，样式表按原生玻璃开关（关）解析",
                    None => "",
                };
                slog(&w, &format!("外观断言 ok {label}：{}{event}{native}（{}）", expect.json(), v["href"].as_str().unwrap_or("")));
                return;
            }
            last = format!("页面={} 事件={} 样式表原生玻璃={} 壳={}", v["g"], v["e"], v["n"], expect.json());
            thread::sleep(Duration::from_millis(300));
        }
        if shell.appearance.published() != Some(first) || shell.appearance.native_toggles() != toggles_at_start {
            slog(&w, &format!("外观断言让位 {label}：检查期间状态又变了，交给后面的检查（{last}）"));
            return;
        }
        slog(&w, &format!("外观断言失败 {label}：{last}"));
    });
}

fn appearance_on_page_load(w: &WebviewWindow<Wry>, url: &Url) {
    if appearance_enabled() {
        check_page_later(w.clone(), format!("（页面加载后 {}）", url.scheme()), 400);
        if url.scheme() == "tauri" {
            // 启动页：文档开始时（首帧之前）是否已拿到外观状态——拿到了才不会先闪一下标准样式
            let w2 = w.clone();
            thread::spawn(move || {
                thread::sleep(Duration::from_millis(300));
                let raw = js(
                    &w2,
                    "JSON.stringify({boot:document.documentElement.getAttribute('data-shell-boot'),glass:document.documentElement.classList.contains('shell-glass'),inset:getComputedStyle(document.documentElement).getPropertyValue('--titlebar-inset').trim(),dark:document.documentElement.classList.contains('shell-dark')})",
                );
                let text: String = serde_json::from_str(&raw).unwrap_or_default();
                slog(&w2, &format!("启动页外观：{text}"));
            });
        }
    }
    if url.scheme() != "http" || FIRST_HTTP_LOAD.swap(true, Ordering::SeqCst) {
        return;
    }
    if std::env::var_os("CPM_DESKTOP_SELFTEST_IPC").is_some() && !IPC_PROBED.swap(true, Ordering::SeqCst) {
        probe_remote_ipc(w.clone());
    }
    if std::env::var_os("CPM_DESKTOP_SELFTEST_RESIZE").is_some() {
        resize_storm(w.clone());
    }
    if std::env::var_os("CPM_DESKTOP_SELFTEST_FIRST_CLICK").is_some() {
        first_click(w.clone());
    }
    if let Some(ms) = env_ms("CPM_DESKTOP_SELFTEST_RT_FLIP_MS") {
        let w = w.clone();
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(ms));
            let now = !appearance::reduce_transparency();
            slog(&w, &format!("模拟系统「减少透明度」→ {now}（覆盖值 + 发 NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification）"));
            appearance::set_reduce_transparency_override(Some(now));
            let _ = w.app_handle().run_on_main_thread(mac::post_accessibility_change);
        });
    }
    if let Some(ms) = env_ms("CPM_DESKTOP_SELFTEST_RELOAD_MS") {
        let w = w.clone();
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(ms));
            slog(&w, "重新加载页面（验证页面加载完成后的外观状态重放）");
            let _ = w.reload();
        });
    }
}

/// 窗口尺寸来回改 40 次（和外观切换同时进行），最后恢复原尺寸。
fn resize_storm(w: WebviewWindow<Wry>) {
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(300));
        let scale = w.scale_factor().unwrap_or(2.0);
        let original = w.inner_size().ok().map(|s| s.to_logical::<f64>(scale));
        let n = 40;
        for i in 0..n {
            let size = LogicalSize::new(1100.0 + f64::from(i % 5) * 70.0, 700.0 + f64::from(i % 4) * 55.0);
            let _ = w.set_size(size);
            thread::sleep(Duration::from_millis(80));
        }
        if let Some(o) = original {
            let _ = w.set_size(o);
        }
        slog(&w, &format!("连续改窗口尺寸 {n} 次完成（期间外观在来回切换）"));
    });
}

/// sidecar 页面上探 Tauri IPC：remote capability 放行的两个窗口命令（带一个不存在的窗口 label：过了 ACL 就报
/// window not found、命令本身不执行）、没放行的命令（应报 not allowed）、壳自己的命令（应报 not allowed），
/// 以及 drag.js 在远端页面生效（双击拖动条 → internal_toggle_maximize；fetch 拦截把目标换成不存在的窗口，不会真缩放）。
fn probe_remote_ipc(w: WebviewWindow<Wry>) {
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(1200));
        let zoomed_before = mac::with_views(&w, |win, _, _, _| win.isZoomed()).unwrap_or(false);
        let started = js(&w, IPC_PROBE_JS);
        let mut result = String::new();
        for _ in 0..20 {
            thread::sleep(Duration::from_millis(300));
            let raw = js(&w, "window.__cpmIpcProbe || ''");
            let text: String = serde_json::from_str(&raw).unwrap_or_default();
            if !text.is_empty() {
                result = text;
                break;
            }
        }
        let zoomed_after = mac::with_views(&w, |win, _, _, _| win.isZoomed()).unwrap_or(false);
        if zoomed_after != zoomed_before {
            slog(&w, "远端 IPC 探测：drag.js 的双击真的缩放了窗口（fetch 拦截没接住，IPC 走了 postMessage），已还原");
            let _ = if zoomed_after { w.unmaximize() } else { w.maximize() };
        }
        if result.is_empty() {
            slog(&w, &format!("远端 IPC 探测失败：没拿到结果（启动返回 {started}）"));
            return;
        }
        slog(&w, &format!("远端 IPC 探测原始结果 {result}"));
        let v: serde_json::Value = serde_json::from_str(&result).unwrap_or_default();
        let verdict = |key: &str| -> &'static str {
            let s = v[key].as_str().unwrap_or("");
            if s == "ok" || s.contains("window not found") {
                "放行"
            } else if s.contains("not allowed") {
                "拒绝"
            } else {
                "未知"
            }
        };
        let drag = v["dragJs"].as_array().is_some_and(|a| a.iter().any(|c| c == "plugin:window|internal_toggle_maximize"));
        slog(
            &w,
            &format!(
                "远端 IPC：internals={} start_dragging={} internal_toggle_maximize={} window.title={} desktop_retry={} drag.js={}",
                v["internals"].as_bool().unwrap_or(false),
                verdict("startDragging"),
                verdict("toggleMaximize"),
                verdict("title"),
                verdict("desktopRetry"),
                if drag { "生效" } else { "未生效" }
            ),
        );
    });
}

const IPC_PROBE_JS: &str = r#"(function(){
  var T = window.__TAURI_INTERNALS__;
  var out = { internals: !!(T && typeof T.invoke === 'function'), origin: location.origin };
  window.__cpmIpcProbe = '';
  if (!out.internals) { window.__cpmIpcProbe = JSON.stringify(out); return 'no-internals'; }
  var P = '__cpm_probe__';
  function probe(cmd, args) {
    return T.invoke(cmd, args || {}).then(function () { return 'ok'; }, function (e) { return 'err:' + String((e && e.message) || e); });
  }
  var seen = [], origFetch = window.fetch;
  window.fetch = function (input, init) {
    try {
      var url = typeof input === 'string' ? input : (input && input.url) || '';
      if (url.indexOf('ipc://') === 0) {
        var cmd = decodeURIComponent(url.replace(/^ipc:\/\/localhost\//, ''));
        seen.push(cmd);
        if (/^plugin:window\|/.test(cmd) && init && typeof init.body === 'string') {
          var body = {};
          try { body = JSON.parse(init.body || '{}') || {}; } catch (e) {}
          if (body.label !== P) { body.label = P; init = Object.assign({}, init, { body: JSON.stringify(body) }); }
        }
      }
    } catch (e) {}
    return origFetch.call(this, input, init);
  };
  Promise.all([
    probe('plugin:window|start_dragging', { label: P }),
    probe('plugin:window|internal_toggle_maximize', { label: P }),
    probe('plugin:window|title', { label: P }),
    probe('desktop_retry', {})
  ]).then(function (r) {
    out.startDragging = r[0]; out.toggleMaximize = r[1]; out.title = r[2]; out.desktopRetry = r[3];
    out.viaFetch = seen.slice();
    var strip = document.createElement('div');
    strip.setAttribute('data-tauri-drag-region', '');
    strip.style.cssText = 'position:fixed;left:0;right:0;top:0;height:28px;z-index:2147483647';
    document.body.appendChild(strip);
    var before = seen.length;
    var o = { bubbles: true, cancelable: true, composed: true, button: 0, clientX: 300, clientY: 10 };
    strip.dispatchEvent(new MouseEvent('mousedown', Object.assign({ detail: 2 }, o)));
    strip.dispatchEvent(new MouseEvent('mouseup', Object.assign({ detail: 2 }, o)));
    setTimeout(function () {
      out.dragJs = seen.slice(before);
      strip.remove();
      window.fetch = origFetch;
      window.__cpmIpcProbe = JSON.stringify(out);
    }, 800);
  });
  return 'started';
})()"#;

// ─── 首击（CPM_DESKTOP_SELFTEST_FIRST_CLICK=1） ──────────────────────
//
// 用户反馈「点一下按钮没反应，要再按一下」：主窗口不是 key window 时（刚点过桌宠——非激活面板点了也会成为 key；
// 或刚用过别的 App），AppKit 收到第一下 mouseDown 先把窗口变成 key，再问命中的视图 acceptsFirstMouse:——
// 回答 NO 就把这一下吞掉，不交给视图。wry 的 WryWebView 按 accept_first_mouse 属性回答（缺省 false），
// 所以界面里任何按钮的第一下都只「激活了窗口」。修法是主窗口开 acceptFirstMouse（tauri.conf.json），与桌宠窗口一致。
//
// 这里在进程内复现：页面里挂一个大按钮（计 mousedown / click），开一个临时小窗口抢走 key，
// 合成一次左键按下 + 抬起（坐标换算到主窗口），投进应用事件队列——由 AppKit 像真点击一样经 NSWindow sendEvent: 分发
// （acceptsFirstMouse: 的判定就在这条路上）。然后在主窗口已是 key 时再点一次，作为「合成点击本身能送到页面」的对照。
// 不需要辅助功能授权（不走 CGEventPost）。结果写进 desktop.log：
//   `[selftest] 首击（主窗口非 key）：mousedown=… click=…` / `[selftest] 再击（主窗口是 key）：mousedown=… click=…`

const FIRST_CLICK_PROBE_JS: &str = r#"(function(){
  var b=document.getElementById('first-click-probe');
  if(!b){
    b=document.createElement('button');b.id='first-click-probe';b.textContent='首击探针';
    b.style.cssText='position:fixed;left:50%;top:50%;width:260px;height:140px;margin:-70px 0 0 -130px;z-index:2147483647;font-size:18px';
    document.body.appendChild(b);
    window.__firstClick={down:0,click:0,at:''};
    b.addEventListener('mousedown',function(e){window.__firstClick.down++;window.__firstClick.at=e.clientX+','+e.clientY;});
    b.addEventListener('click',function(){window.__firstClick.click++;});
  }
  var r=b.getBoundingClientRect();
  return JSON.stringify({x:r.left+r.width/2,y:r.top+r.height/2,h:innerHeight});
})()"#;

/// 页面里探针按钮的计数（mousedown / click / 按下时的视口坐标）。
fn first_click_counts(w: &WebviewWindow<Wry>) -> (u64, u64, String) {
    let raw = js(w, "JSON.stringify(window.__firstClick||{})");
    let text: String = serde_json::from_str(&raw).unwrap_or_default();
    let v: serde_json::Value = serde_json::from_str(&text).unwrap_or_default();
    (
        v.get("down").and_then(serde_json::Value::as_u64).unwrap_or(0),
        v.get("click").and_then(serde_json::Value::as_u64).unwrap_or(0),
        v.get("at").and_then(serde_json::Value::as_str).unwrap_or("").to_string(),
    )
}

/// 在主窗口的 (x, y)（页面视口 CSS 像素，左上原点；vh = 视口高）合成一次左键按下 + 抬起，投进应用事件队列。
/// WKWebView 可能比视口高（顶部有内容内缩），差值按顶部内缩算。返回窗口坐标（换算失败返回 None）。
fn post_click(w: &WebviewWindow<Wry>, x: f64, y: f64, vh: f64) -> Option<(f64, f64)> {
    mac::with_views(w, move |win, wk, _, mtm| {
        let view: &NSView = wk;
        let height = view.bounds().size.height;
        let top = (height - vh).max(0.0) + y;
        let local = NSPoint::new(x, if view.isFlipped() { top } else { height - top });
        let at = view.convertPoint_toView(local, None);
        let app = NSApplication::sharedApplication(mtm);
        let now = objc2_foundation::NSProcessInfo::processInfo().systemUptime();
        for (i, kind) in [NSEventType::LeftMouseDown, NSEventType::LeftMouseUp].into_iter().enumerate() {
            let ev = NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
                kind,
                at,
                NSEventModifierFlags::empty(),
                now + i as f64 * 0.05,
                win.windowNumber(),
                None,
                0,
                1,
                if kind == NSEventType::LeftMouseDown { 1.0 } else { 0.0 },
            )?;
            app.postEvent_atStart(&ev, false);
        }
        Some((at.x, at.y))
    })
    .flatten()
}

thread_local! {
    /// 首击自测的临时 key 窗口（只在主线程上碰）。
    static KEY_THIEF: std::cell::RefCell<Option<Retained<objc2_app_kit::NSWindow>>> = const { std::cell::RefCell::new(None) };
}

/// 开一个临时小窗口并让它成为 key（与「刚点过桌宠」同一状态：同一 App 里另一个窗口是 key，主窗口不是）；
/// 返回 (主窗口是否 key, 临时窗口是否 key)。
fn steal_key(w: &WebviewWindow<Wry>) -> Option<(bool, bool)> {
    mac::with_views(w, |main, _, _, mtm| {
        let rect = objc2_foundation::NSRect::new(NSPoint::new(60.0, 60.0), objc2_foundation::NSSize::new(240.0, 60.0));
        // NSBackingStoreBuffered = 2；直接 msg_send，免得为一个调试窗口给 objc2-app-kit 加 NSGraphics feature
        // SAFETY: initWithContentRect:styleMask:backing:defer: 的四个参数类型与 AppKit 声明一致（NSRect / NSUInteger / NSUInteger / BOOL）
        let thief: Retained<objc2_app_kit::NSWindow> = unsafe {
            objc2::msg_send![<objc2_app_kit::NSWindow as objc2::MainThreadOnly>::alloc(mtm), initWithContentRect: rect,
                styleMask: objc2_app_kit::NSWindowStyleMask::Titled, backing: 2usize, defer: false]
        };
        // SAFETY: 由 KEY_THIEF 持有，关闭时不让 AppKit 再释放一次
        unsafe { thief.setReleasedWhenClosed(false) };
        thief.setTitle(&NSString::from_str("首击自测：临时 key 窗口"));
        thief.makeKeyAndOrderFront(None);
        let r = (main.isKeyWindow(), thief.isKeyWindow());
        KEY_THIEF.with(|t| *t.borrow_mut() = Some(thief));
        r
    })
}

fn release_key_thief(w: &WebviewWindow<Wry>) {
    let _ = on_main(w, |_| {
        KEY_THIEF.with(|t| {
            if let Some(win) = t.borrow_mut().take() {
                win.orderOut(None);
                win.close();
            }
        })
    });
}

fn main_is_key(w: &WebviewWindow<Wry>) -> bool {
    mac::with_views(w, |main, _, _, _| main.isKeyWindow()).unwrap_or(false)
}

fn first_click(w: WebviewWindow<Wry>) {
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(1500));
        let active = bring_to_front(&w);
        let raw = js(&w, FIRST_CLICK_PROBE_JS);
        let text: String = serde_json::from_str(&raw).unwrap_or_default();
        let center: serde_json::Value = serde_json::from_str(&text).unwrap_or_default();
        let num = |k: &str| center.get(k).and_then(serde_json::Value::as_f64);
        let (Some(x), Some(y), Some(vh)) = (num("x"), num("y"), num("h")) else {
            slog(&w, &format!("首击自测跳过：页面里挂不上探针按钮（{raw}）"));
            return;
        };
        let accept = mac::with_views(&w, |_, wk, _, _| {
            // SAFETY: acceptsFirstMouse: 是 NSView 的公开方法（WryWebView 覆写），参数可以是 nil
            let ok: bool = unsafe { objc2::msg_send![wk, acceptsFirstMouse: std::ptr::null::<NSEvent>()] };
            ok
        });
        slog(&w, &format!("首击自测：App 在前台={active}，WKWebView acceptsFirstMouse={accept:?}"));

        // 1) 主窗口非 key 时点一下
        let Some((main_key, thief_key)) = steal_key(&w) else {
            slog(&w, "首击自测跳过：开不了临时 key 窗口");
            return;
        };
        thread::sleep(Duration::from_millis(400));
        if main_key || !thief_key {
            slog(&w, &format!("首击自测跳过：没能让主窗口失去 key（主窗口 key={main_key}，临时窗口 key={thief_key}）"));
            release_key_thief(&w);
            return;
        }
        let at = post_click(&w, x, y, vh);
        thread::sleep(Duration::from_millis(900));
        let (down, click, pos) = first_click_counts(&w);
        slog(
            &w,
            &format!(
                "首击（主窗口非 key）：mousedown={down} click={click}（视口 {x:.0},{y:.0} → 窗口 {at:?}，页面收到 {pos:?}）；点完主窗口 key={}",
                main_is_key(&w)
            ),
        );

        // 2) 对照：主窗口是 key 时再点一下（证明合成点击本身送得到页面；第一下被吞时窗口此刻已被它变成 key）
        if !main_is_key(&w) {
            let _ = bring_to_front(&w);
        }
        let _ = post_click(&w, x, y, vh);
        thread::sleep(Duration::from_millis(900));
        let (down2, click2, _) = first_click_counts(&w);
        slog(
            &w,
            &format!(
                "再击（主窗口是 key）：mousedown={down2} click={click2}（这一下 +{} / +{}）",
                down2.saturating_sub(down),
                click2.saturating_sub(click)
            ),
        );
        release_key_thief(&w);
        slog(&w, if click == 1 { "首击结论：一下就生效" } else { "首击结论：第一下被吞（只激活了窗口）" });
    });
}
