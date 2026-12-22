//! 指令操作（CUA）覆盖层窗口的壳侧：每个显示器一扇透明、点击穿透、置顶的覆盖层 WebviewWindow
//! （label `cua-overlay-0`、`cua-overlay-1`…，地址 `<sidecar>/overlay?ox=<x>&oy=<y>&w=<w>&h=<h>`）。
//! 页面只渲染不交互（光标飞行 / 圈选 / 提示 / 墨迹），连 sidecar 的 `/ws/cua-overlay`（页面自己发起）。
//!
//! 坐标：`ox/oy/w/h` 是显示器整屏范围（逻辑像素，主屏左上角为原点）——与覆盖层页面 / 光标流的全局点坐标同一体系；
//! 页面按 `ox/oy` 把自己显示器里的全局点换算成本地坐标。
//!
//! 窗口属性：透明、无边框、无阴影、不可改尺寸 / 最小化 / 关闭、置顶（高于普通窗口与桌宠）、跟随所有桌面 + 全屏应用旁可见、
//! 不进任务栏、不抢焦点、整窗鼠标穿透（点击落到下层应用）、被盖住 / 不聚焦时也不让 WebKit 节流（背景节流关掉）。
//! macOS 原生层（src/overlay.rs 的 prepare_native）照桌宠那套换非激活面板（进得了别的 App 的全屏 Space）、
//! 去标题栏、透明背景、无阴影、`setIgnoresMouseEvents(true)`、`setCanHide(false)` / `setHidesOnDeactivate(false)`、
//! 设 window level 与 collectionBehavior、WKWebView 不画白底（不闪白）。
//!
//! 生命周期：本机服务就绪（on_ready）后按当时的显示器配置建齐（visible(false) 建出来、页面加载完成再显示，不闪白）；
//! 覆盖层创建失败只记日志，不阻塞启动。本机服务退出 / 崩溃时全部隐藏；退出前 hide_for_exit 关掉全部窗口。
//! 显示器插拔 / 改分辨率由 observe_monitor_changes 监听 NSApplicationDidChangeScreenParametersNotification 重新对齐。
//!
//! 线程：碰窗口的函数都在主线程跑（main.rs 经 run_on_main_thread 投递；通知回调也在主队列上）。

use std::collections::HashMap;
use std::ffi::OsString;
use std::sync::atomic::Ordering;
use std::sync::{Mutex, MutexGuard};

use tauri::utils::config::BackgroundThrottlingPolicy;
use tauri::webview::{NewWindowResponse, PageLoadEvent, PageLoadPayload};
use tauri::{
    AppHandle, LogicalPosition, LogicalSize, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent, Wry,
};

use crate::pet::{js_num, Rect};
use crate::ShellState;

/// 覆盖层窗口 label 的前缀（capabilities/cua-overlay.json 按 `cua-overlay-*` 授权）。
pub const LABEL_PREFIX: &str = "cua-overlay-";

/// 第 i 块显示器的覆盖层窗口 label。
pub fn label_for(index: usize) -> String {
    format!("{LABEL_PREFIX}{index}")
}

/// sidecar 根地址 → 第 i 块显示器覆盖层页的地址。
pub fn overlay_url(base: &Url, r: &Rect) -> Result<Url, String> {
    let mut url = base.join("overlay").map_err(|e| format!("拼覆盖层页地址失败：{base} + overlay：{e}"))?;
    if url.origin() != base.origin() {
        return Err(format!("覆盖层页不是本机服务的地址：{url}"));
    }
    url.query_pairs_mut()
        .append_pair("ox", &js_num(r.x))
        .append_pair("oy", &js_num(r.y))
        .append_pair("w", &js_num(r.w))
        .append_pair("h", &js_num(r.h));
    Ok(url)
}

/// 覆盖层模块的状态：只记每个 label 最近一次加载的显示器矩形与页面地址（相同就不重设位置 / 重载页面）。
pub struct Overlay {
    inner: Mutex<Inner>,
}

#[derive(Default)]
struct Inner {
    /// label → 最近一次加载的显示器矩形与页面地址（相同就不重设位置 / 重载页面）。
    loaded: HashMap<String, (Rect, Url)>,
}

impl Overlay {
    pub fn new() -> Overlay {
        Overlay { inner: Mutex::new(Inner::default()) }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// 显示器整屏范围（逻辑像素，主屏左上角为原点）：tao 的 position / size 是物理像素（按各自倍率），
/// `to_logical` 除回该显示器的倍率，与宠物 / 光标流同一套逻辑坐标系。
fn monitor_rects(app: &AppHandle) -> Vec<Rect> {
    let monitors = app.available_monitors().unwrap_or_default();
    monitors
        .iter()
        .map(|m| {
            let s = m.scale_factor();
            let s = if s > 0.0 && s.is_finite() { s } else { 1.0 };
            let p = m.position().to_logical::<f64>(s);
            let z = m.size().to_logical::<f64>(s);
            Rect { x: p.x, y: p.y, w: z.width, h: z.height }
        })
        .collect()
}

/// 主线程：按当前显示器配置对齐覆盖层窗口（幂等，随时可调）：缺的建、有的挪位置 / 改尺寸 / 重导航、
/// 多出来（显示器变少）的销毁。`why` 只进日志。
pub fn reconcile(shell: &ShellState, app: &AppHandle, base: &Url, why: &str) {
    if shell.quitting.load(Ordering::SeqCst) {
        return; // 退出途中不再动窗口
    }
    let rects = monitor_rects(app);
    if rects.is_empty() {
        shell.note(&format!("覆盖层：没有可用显示器，跳过（{why}）"));
        return;
    }
    let mut desired: Vec<(String, Rect, Url)> = Vec::with_capacity(rects.len());
    for (i, r) in rects.iter().enumerate() {
        let label = label_for(i);
        match overlay_url(base, r) {
            Ok(url) => desired.push((label, *r, url)),
            Err(e) => shell.note(&format!("覆盖层 {label}：{e}（{why}）")),
        }
    }
    // 显示器变少：多余的窗口关掉
    let stale: Vec<String> = {
        let g = shell.overlay.lock();
        g.loaded.keys().filter(|l| !desired.iter().any(|(d, _, _)| d == *l)).cloned().collect()
    };
    for label in stale {
        shell.overlay.lock().loaded.remove(&label);
        if let Some(w) = app.get_webview_window(&label) {
            let _ = w.hide();
            match w.destroy() {
                Ok(()) => shell.note(&format!("覆盖层 {label}：关闭（显示器变少；{why}）")),
                Err(e) => shell.note(&format!("覆盖层 {label}：关闭失败（{e}；{why}）")),
            }
        }
    }
    for (label, rect, url) in desired {
        let prev = shell.overlay.lock().loaded.get(&label).cloned();
        if let Some(w) = app.get_webview_window(&label) {
            let moved = prev.as_ref().map_or(true, |(r, _)| *r != rect);
            let reload = prev.as_ref().map_or(true, |(_, u)| *u != url);
            if moved {
                // 先改尺寸再定位置（与 pet::pet_set_size 同序）
                let _ = w.set_size(LogicalSize::new(rect.w, rect.h));
                let _ = w.set_position(LogicalPosition::new(rect.x, rect.y));
            }
            if reload {
                match w.navigate(url.clone()) {
                    Ok(()) => shell.note(&format!("覆盖层 {label}：加载页面 {url}")),
                    Err(e) => shell.note(&format!("覆盖层 {label}：导航失败（{e}）→ {url}")),
                }
            }
            if moved || reload {
                shell.overlay.lock().loaded.insert(label.clone(), (rect, url.clone()));
                shell.note(&format!(
                    "覆盖层 {label}：对齐到 {}×{} @ {},{} → {url}（{why}）",
                    js_num(rect.w),
                    js_num(rect.h),
                    js_num(rect.x),
                    js_num(rect.y)
                ));
            }
            if !w.is_visible().unwrap_or(false) {
                order_front(&w);
            }
        } else {
            match create(shell, app, &label, rect, &url) {
                Ok(_) => {
                    shell.overlay.lock().loaded.insert(label.clone(), (rect, url.clone()));
                    shell.note(&format!(
                        "覆盖层 {label}：创建窗口 {}×{} @ {},{} → {url}（{why}）",
                        js_num(rect.w),
                        js_num(rect.h),
                        js_num(rect.x),
                        js_num(rect.y)
                    ));
                }
                Err(e) => shell.note(&format!("覆盖层 {label}：创建窗口失败（{e}），不影响启动（{why}）")),
            }
        }
    }
}

/// 隐藏全部覆盖层（本机服务崩溃 / 异常退出时：页面已经死了，别盖在桌面上）。
/// 同时清掉 loaded 记录：下次就绪（哪怕换了地址 / 同端口重起）时 reconcile 会重新导航页面（旧页面里的 WS 已经断了）。
pub fn hide_all(shell: &ShellState, app: &AppHandle, why: &str) {
    let cleared = {
        let mut g = shell.overlay.lock();
        let n = g.loaded.len();
        g.loaded.clear();
        n
    };
    let labels: Vec<String> =
        app.webview_windows().keys().filter(|l| l.starts_with(LABEL_PREFIX)).cloned().collect();
    let mut n = 0;
    for label in labels {
        if let Some(w) = app.get_webview_window(&label) {
            if w.is_visible().unwrap_or(false) {
                let _ = w.hide();
                n += 1;
            }
        }
    }
    if n > 0 || cleared > 0 {
        shell.note(&format!("覆盖层：隐藏 {n} 扇窗口、清除 {cleared} 条加载记录（{why}）"));
    }
}

/// ExitRequested：退出前关掉全部覆盖层窗口。
pub fn hide_for_exit(app: &AppHandle) {
    let windows: Vec<(String, WebviewWindow<Wry>)> =
        app.webview_windows().into_iter().filter(|(label, _)| label.starts_with(LABEL_PREFIX)).collect();
    let n = windows.len();
    for (_label, w) in windows {
        let _ = w.hide();
        let _ = w.destroy();
    }
    if n > 0 {
        app.state::<ShellState>().note(&format!("覆盖层：退出前关闭 {n} 扇窗口"));
    }
}

/// 主线程：建一扇覆盖层的 WebviewWindow（visible(false) 建出来；页面加载完成在 on_page_load 里显示，不闪白）。
fn create(shell: &ShellState, app: &AppHandle, label: &str, rect: Rect, url: &Url) -> Result<WebviewWindow<Wry>, String> {
    let on_load = shell.clone();
    let on_new = shell.clone();
    let label_owned = label.to_string();
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::External(url.clone()))
        .title("CPM-o Desktop 指令操作覆盖层")
        .decorations(false)
        .shadow(false)
        .resizable(false)
        // 不能最小化 / 关闭：覆盖层只随 CUA 模式显示（⌘M / ⌘W 落到它身上只响一声；本来也拿不到焦点）
        .minimizable(false)
        .maximizable(false)
        .closable(false)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .skip_taskbar(true)
        .focused(false)
        .visible(false)
        .inner_size(rect.w, rect.h)
        .position(rect.x, rect.y)
        // 覆盖层页面一直在画（光标飞行 / 呼吸动画）：被别的窗口盖住 / 不在前面时也别让 WebKit 节流
        .background_throttling(BackgroundThrottlingPolicy::Disabled)
        .on_new_window(move |url, _features| {
            if matches!(url.scheme(), "http" | "https" | "mailto") {
                on_new.note(&format!("覆盖层页新窗口请求 → 系统浏览器：{url}"));
                on_new.open_external(vec![OsString::from(url.as_str())]);
            }
            NewWindowResponse::Deny
        })
        .on_page_load(move |w, payload| on_page_load(&on_load, &label_owned, &w, &payload));
    // macOS 不开 macos-private-api，builder 没有透明效果：透明化在建好后由 prepare_native 运行时做；
    // Windows / Linux 在建窗时就透明
    #[cfg(not(target_os = "macos"))]
    let builder = builder.transparent(true);
    let w = builder.build().map_err(|e| e.to_string())?;
    // 透明区域不挡点击：整窗穿透（Linux 等窗口 realize 后再设，见 order_front）
    #[cfg(not(target_os = "linux"))]
    let _ = w.set_ignore_cursor_events(true);
    #[cfg(target_os = "macos")]
    match prepare_native(&w) {
        Ok(how) => shell.note(&format!("覆盖层 {label}：原生覆盖层已就位（{how}）")),
        Err(why) => shell.note(&format!("覆盖层 {label}：原生覆盖层没配全，窗口仍是普通窗口（{why}）")),
    }
    // 无边框 + 不可关闭 + 整窗穿透，正常拿不到关闭请求；保险起见一律拦下
    w.on_window_event(|event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
        }
    });
    Ok(w)
}

/// 页面加载完成：显示覆盖层（不抢焦点、不激活 App）。建窗时 visible(false)、透明化已就位，显示出来就是透明的。
fn on_page_load(shell: &ShellState, label: &str, w: &WebviewWindow<Wry>, payload: &PageLoadPayload<'_>) {
    if payload.event() != PageLoadEvent::Finished {
        return;
    }
    shell.note(&format!("覆盖层 {label}：页面加载完成 {}", payload.url()));
    order_front(w);
}

/// macOS 原生配置（主线程，visible(false) 建出来、首次显示之前调）：
/// 1. 先照桌宠那套换成非激活面板（NSPanel 子类 CpmPetPanel + NonactivatingPanel + WindowServer 防激活标记）——
///    普通 NSWindow 进不了别的 App 的全屏 Space（见 pet.rs mod panel）。换不成只影响全屏 Space 里的可见性；
/// 2. 去掉标题栏位、窗口透明（不透明 + 透明背景）、无阴影、`setIgnoresMouseEvents(true)` 整窗点击穿透、
///    不随 ⌘H 隐藏（setCanHide(false)）、失活不隐藏（setHidesOnDeactivate(false)）、不进「窗口」菜单；
/// 3. window level = NSStatusWindowLevel（25）：高于普通窗口（0）和桌宠的浮层（NSFloatingWindowLevel 3），
///    又低于弹出菜单（NSPopUpMenuWindowLevel 101）与屏保（NSScreenSaverWindowLevel 1000）——
///    整窗穿透本来就不吃点击，菜单弹出 / 系统对话框也不会被这一层挡住；
/// 4. collectionBehavior = CanJoinAllSpaces | FullScreenAuxiliary | Stationary | IgnoresCycle：
///    跟随所有 Space + 别的 App 的全屏 Space，Exposé 时不动，⌘` 不参与轮换；
/// 5. WKWebView 不画白底（drawsBackground=false + 回弹区透明，与桌宠同一套），显示出来就是透明的、不闪白。
#[cfg(target_os = "macos")]
fn prepare_native(w: &WebviewWindow<Wry>) -> Result<String, String> {
    use objc2_app_kit::NSWindowCollectionBehavior as B;
    use objc2_app_kit::{NSColor, NSStatusWindowLevel, NSWindowStyleMask};

    crate::appearance::platform::with_views(w, |win, wk, _, _| {
        let panel = crate::pet::into_nonactivating_panel(win, wk);
        // 无边框：只摘 Titled，保留换类后加上的 NonactivatingPanel 位
        win.setStyleMask(NSWindowStyleMask(win.styleMask().0 & !NSWindowStyleMask::Titled.0));
        win.setOpaque(false);
        win.setBackgroundColor(Some(&NSColor::clearColor()));
        win.setHasShadow(false);
        // 同步设一次：tao 的 set_ignore_cursor_events 是异步派发的，显示出来的第一帧就是穿透的
        win.setIgnoresMouseEvents(true);
        win.setCanHide(false);
        win.setHidesOnDeactivate(false);
        win.setExcludedFromWindowsMenu(true);
        win.setLevel(NSStatusWindowLevel);
        win.setCollectionBehavior(
            win.collectionBehavior() | B::CanJoinAllSpaces | B::FullScreenAuxiliary | B::Stationary | B::IgnoresCycle,
        );
        crate::appearance::platform::set_draws_background(wk, false);
        // SAFETY: 公开 API（macOS 12+），主线程
        unsafe { wk.setUnderPageBackgroundColor(Some(&NSColor::clearColor())) };
        panel
    })
    .unwrap_or_else(|| Err("拿不到 NSWindow / WKWebView（不在主线程？）".to_string()))
}

/// 显示但不抢焦点、不激活 App（orderFrontRegardless；等价 Electron showInactive）。
#[cfg(target_os = "macos")]
fn order_front(w: &WebviewWindow<Wry>) {
    if crate::appearance::platform::with_views(w, |win, _, _, _| win.orderFrontRegardless()).is_none() {
        let _ = w.show();
    }
}

#[cfg(not(target_os = "macos"))]
fn order_front(w: &WebviewWindow<Wry>) {
    let _ = w.show();
    #[cfg(target_os = "linux")]
    {
        // Linux：tao 在窗口还没 realize 时设穿透会 panic（见 pet.rs）；显示之后再设一次
        let _ = w.set_ignore_cursor_events(true);
    }
}

/// macOS：显示器配置变化（插拔显示器 / 改分辨率 / 改排列）→ 重新对齐覆盖层窗口。
/// 观察者跟进程同寿（不保存 token）；回调在主队列上。
#[cfg(target_os = "macos")]
pub fn observe_monitor_changes(shell: &ShellState, app: &AppHandle) {
    use std::ptr::NonNull;

    use block2::RcBlock;
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSApplicationDidChangeScreenParametersNotification, NSWorkspace};
    use objc2_foundation::{NSNotification, NSOperationQueue};

    if MainThreadMarker::new().is_none() {
        return;
    }
    let s = shell.clone();
    let h = app.clone();
    let block = RcBlock::new(move |_n: NonNull<NSNotification>| {
        let s = s.clone();
        let h2 = h.clone();
        let _ = h.run_on_main_thread(move || {
            if let Some(base) = s.ready_base() {
                reconcile(&s, &h2, &base, "显示器配置变化");
            }
        });
    });
    let center = NSWorkspace::sharedWorkspace().notificationCenter();
    // SAFETY: 名字是 AppKit 导出的常量；主队列回调，观察者跟进程同寿
    unsafe {
        let token = center.addObserverForName_object_queue_usingBlock(
            Some(NSApplicationDidChangeScreenParametersNotification),
            None,
            Some(&NSOperationQueue::mainQueue()),
            &block,
        );
        std::mem::forget(token);
    }
}

#[cfg(not(target_os = "macos"))]
pub fn observe_monitor_changes(_shell: &ShellState, _app: &AppHandle) {}

/// 供单测：初始状态没有任何已加载窗口（也能保证 Overlay 的锁在测试里可用）。
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlay_url_shape() {
        let base = Url::parse("http://127.0.0.1:43123/").unwrap();
        let r = Rect { x: -1920.0, y: 0.0, w: 1920.0, h: 1080.5 };
        let u = overlay_url(&base, &r).unwrap();
        assert_eq!(u.as_str(), "http://127.0.0.1:43123/overlay?ox=-1920&oy=0&w=1920&h=1080.5");
    }

    #[test]
    fn overlay_labels_are_indexed() {
        assert_eq!(label_for(0), "cua-overlay-0");
        assert_eq!(label_for(2), "cua-overlay-2");
        assert!(LABEL_PREFIX.starts_with("cua-overlay-"));
    }
}
