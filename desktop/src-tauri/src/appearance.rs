//! 外观（液态玻璃）的原生层：壳侧加 / 撤原生窗口材质、开关原生玻璃，并与 sidecar、页面联动（契约 v2，见 desktop/README.md）。
//!
//! 输入
//!   - sidecar stdout 行 `[cpm-harness:appearance] {"theme":"standard"|"glass","appearance":"light"|"dark"}`（main.rs 的 on_line 转进来；
//!     appearance 是 v2 加的「配色是否暗色」，v1 的老 sidecar 不带 → 按 light）；
//!   - 启动时 `${CPMO_HOME:-~/.cpm-harness}/shell-state.json` 里上次的生效值：创建窗口后、sidecar 就绪前就按它上材质、开原生玻璃；
//!   - 系统「减少透明度」：macOS `NSWorkspace.accessibilityDisplayShouldReduceTransparency`（变化时系统通知 + 窗口聚焦时重查），
//!     Windows「个性化 → 颜色 → 透明效果」。开着时一律不上材质、不开原生玻璃。
//!
//! 输出
//!   - 原生窗口材质（仅当 theme=glass、本机有材质、没开减少透明度、这一轮没失败过）：
//!     macOS 26+   NSGlassEffectView（Liquid Glass，Regular）  | macOS 13–25  NSVisualEffectView（UnderWindowBackground）
//!     Windows 11  Mica                                         | Windows 10   Acrylic
//!     macOS 上材质视图以「兄弟视图」插在 WKWebView 下面（window-vibrancy 默认行为），**绝不**用 LiquidGlassOptions::content_view
//!     把 WKWebView 挪进 NSGlassEffectView.contentView——打包态的 Tauri 2.11 + WKWebView 会 OBJC abort（Tauri PR #14454）。
//!     同时窗口透明化（NSWindow 非不透明 + 透明背景 + WKWebView 不画默认白底）、窗口外观跟配色明暗（light → Aqua，dark → DarkAqua：
//!     窗口玻璃与红绿灯跟着变浅 / 变深）、标题栏切 overlay（内容延伸到标题栏下，红绿灯浮在玻璃上，页面在顶部 titlebarInset 放
//!     data-tauri-drag-region 拖动条）；其余一切情况完整还原成第一次进 glass 前记下的原貌——standard 与没有这个功能时逐项一致
//!     （窗口外观也还原成原来的跟随系统）。
//!   - 原生玻璃开关（仅 macOS 26+、theme=glass、没开减少透明度、窗口材质此刻生效，且 WKWebView 响应这个私有选择子）：
//!     `-[WKWebView _setUseSystemAppearance:YES]`，开着时页面 CSS 里的 `-apple-visual-effect: -apple-system-glass-material*`
//!     才会被解析、由系统画真正的 Liquid Glass（docs/liquid-glass-demo/native/WEBKIT-GLASS.md）。它只在**解析样式表时**生效：
//!     启动时按 shell-state.json 在导航到 sidecar 界面之前开；运行中切档后 main.rs 重新加载界面（reconcile 报 native_toggled）。
//!     标准档一律关：开着会让系统深色下原生表单控件整体变深、默认链接色变成系统蓝，标准档就不再与原来逐像素一致。
//!     要求窗口材质生效：那时窗口外观已按配色固定成 Aqua / DarkAqua，开关带来的原生表单控件明暗与配色一致；材质没上成时
//!     窗口外观是原貌（跟随系统），开着的话系统深色下浅色配色的页面会冒出深色表单控件。Windows / 其它平台没有（WebView2 无等价物）。
//!   - 页面：每次应用 / 撤销之后、每次页面加载完成（含启动页）执行
//!     window.__CPM_SHELL_APPEARANCE__={"theme":…,"material":…,"titlebarInset":…,"reduceTransparency":…,"appearance":…,"nativeGlass":…};
//!     window.dispatchEvent(new CustomEvent('cpm-shell-appearance',{detail:window.__CPM_SHELL_APPEARANCE__}));
//!     material 是「此刻实际生效」的原生材质（standard、上材质失败、开了减少透明度时都是 none）；appearance 是 sidecar 报的配色明暗；
//!     nativeGlass 是此刻原生玻璃开关开没开。前四个字段与 v1 一字不差，新字段追加在后面（老页面忽略）。
//!     macOS 另在文档开始时注入同一个对象（WKUserScript），页面的启动脚本同步就能读到，启动页 / 界面不会先闪一下标准样式。
//!   - sidecar：拉起时注入 `CPM_DESKTOP_SHELL_FEATURES`（壳能力，逗号分隔；原生玻璃可用时带 native-glass）。
//!
//! 所有碰窗口 / WKWebView 的函数都只能在主线程调用（reconcile / refresh_inset / replay）。

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};

use tauri::{WebviewWindow, Wry};

/// 外观行前缀（后接单行 JSON）。改这里必须同步 packages/admin-server/src/desktop.ts。
pub const LINE_PREFIX: &str = "[cpm-harness:appearance] ";
/// 壳能力环境变量（sidecar 的 /app/info 原样回传）。
pub const FEATURES_ENV: &str = "CPM_DESKTOP_SHELL_FEATURES";
/// 数据目录里记住上次生效外观的文件（下次启动在 sidecar 就绪前就按它上材质）。
pub const STATE_FILE: &str = "shell-state.json";
/// 页面事件名。
pub const PAGE_EVENT: &str = "cpm-shell-appearance";
/// 文档开始脚本的标记：重新安装时只替换带这个前缀的那一条。
pub const DOC_START_MARKER: &str = "/*cpm-shell-appearance*/";
/// 壳能力里「原生玻璃开关可用」的标记（/app/info 的 shell.nativeGlass 据此）。
pub const NATIVE_GLASS_FEATURE: &str = "native-glass";

// ─── 词表 ────────────────────────────────────────────────────────────

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Theme {
    Standard,
    Glass,
}

impl Theme {
    pub fn as_str(self) -> &'static str {
        match self {
            Theme::Standard => "standard",
            Theme::Glass => "glass",
        }
    }

    pub fn parse(s: &str) -> Option<Theme> {
        match s {
            "standard" => Some(Theme::Standard),
            "glass" => Some(Theme::Glass),
            _ => None,
        }
    }
}

/// 配色明暗（契约 v2 外观行的 `appearance` 字段：sidecar 按 core 的 isDarkPalette(配色) 报）。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Scheme {
    Light,
    Dark,
}

impl Scheme {
    pub fn as_str(self) -> &'static str {
        match self {
            Scheme::Light => "light",
            Scheme::Dark => "dark",
        }
    }

    /// 只认 `"dark"`；缺字段（v1 的老 sidecar / 老 shell-state.json）、不是字符串、看不懂的值一律 light——与 v1「玻璃档固定浅色」一致。
    pub fn from_json(v: Option<&serde_json::Value>) -> Scheme {
        match v.and_then(|v| v.as_str()) {
            Some("dark") => Scheme::Dark,
            _ => Scheme::Light,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Scheme::Light => "浅色",
            Scheme::Dark => "深色",
        }
    }

    /// 日志里的 AppKit 外观名。
    fn appkit(self) -> &'static str {
        match self {
            Scheme::Light => "Aqua",
            Scheme::Dark => "DarkAqua",
        }
    }
}

/// sidecar 报来的期望外观（一行外观行；shell-state.json 记的也是它）。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Desired {
    pub theme: Theme,
    pub scheme: Scheme,
}

impl Desired {
    /// 没有 shell-state.json / 读不懂时的起点：什么都不加（sidecar 的外观行来了再按它）。
    pub const STANDARD: Desired = Desired { theme: Theme::Standard, scheme: Scheme::Light };

    /// 日志用：`glass（深色配色）`。
    pub fn describe(self) -> String {
        format!("{}（{}配色）", self.theme.as_str(), self.scheme.label())
    }
}

/// 解析外观行的 JSON 部分：`{"theme":"glass","appearance":"dark"}`（appearance 可缺 = light）。
/// theme 看不懂就报错（壳记日志、不动外观）；多余的字段忽略（往后加字段不打坏老壳，v1 壳也是这样忽略 appearance 的）。
pub fn parse_line(raw: &str) -> Result<Desired, String> {
    let v: serde_json::Value = serde_json::from_str(raw).map_err(|e| format!("不是 JSON：{e}"))?;
    let t = v.get("theme").and_then(|t| t.as_str()).ok_or_else(|| "缺 theme 字段".to_string())?;
    let theme = Theme::parse(t).ok_or_else(|| format!("不认识的 theme：{t}"))?;
    Ok(Desired { theme, scheme: Scheme::from_json(v.get("appearance")) })
}

/// 原生窗口材质。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Material {
    LiquidGlass,
    Vibrancy,
    Mica,
    Acrylic,
    None,
}

impl Material {
    pub fn as_str(self) -> &'static str {
        match self {
            Material::LiquidGlass => "liquid-glass",
            Material::Vibrancy => "vibrancy",
            Material::Mica => "mica",
            Material::Acrylic => "acrylic",
            Material::None => "none",
        }
    }

    #[cfg_attr(not(debug_assertions), allow(dead_code))]
    pub fn parse(s: &str) -> Option<Material> {
        match s {
            "liquid-glass" => Some(Material::LiquidGlass),
            "vibrancy" => Some(Material::Vibrancy),
            "mica" => Some(Material::Mica),
            "acrylic" => Some(Material::Acrylic),
            "none" => Some(Material::None),
            _ => None,
        }
    }
}

/// 页面看到的运行时状态（契约第 3 条）。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct PageState {
    pub theme: Theme,
    /// 此刻实际生效的原生材质
    pub material: Material,
    /// 页面顶部要让出的 px（overlay 标题栏的实际高度；没 overlay 为 0）
    pub titlebar_inset: u32,
    pub reduce_transparency: bool,
    /// v2：sidecar 报的配色明暗（和 theme 一样是「壳所知的期望」；窗口外观只在上了材质时跟它走）
    pub scheme: Scheme,
    /// v2：此刻原生玻璃开关开没开（开着时页面 CSS 的 -apple-visual-effect 才生效）
    pub native_glass: bool,
}

impl PageState {
    /// `{"theme":"glass","material":"liquid-glass","titlebarInset":32,"reduceTransparency":false,"appearance":"light","nativeGlass":true}`
    /// （键序固定；前四个与 v1 一字不差，v2 的两个追加在后面）
    pub fn json(&self) -> String {
        format!(
            r#"{{"theme":"{}","material":"{}","titlebarInset":{},"reduceTransparency":{},"appearance":"{}","nativeGlass":{}}}"#,
            self.theme.as_str(),
            self.material.as_str(),
            self.titlebar_inset,
            self.reduce_transparency,
            self.scheme.as_str(),
            self.native_glass
        )
    }

    /// 页面加载完成 / 状态变化时 eval 的脚本（契约原文）。
    pub fn eval_js(&self) -> String {
        format!(
            "window.__CPM_SHELL_APPEARANCE__={};window.dispatchEvent(new CustomEvent('{PAGE_EVENT}',{{detail:window.__CPM_SHELL_APPEARANCE__}}));",
            self.json()
        )
    }

    /// 文档开始时注入的脚本：只赋值、不发事件（此时页面还没有监听者）。
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub fn doc_start_js(&self) -> String {
        format!("{DOC_START_MARKER}window.__CPM_SHELL_APPEARANCE__={};", self.json())
    }

    /// 日志用的一句话。`window` = 上了材质时窗口外观被设成的明暗（None = 原貌）；`native_note` = 原生玻璃为什么没开（开着时不看）。
    fn describe(&self, overlay: bool, window: Option<Scheme>, native_note: &str) -> String {
        let what = match self.material {
            Material::None if self.theme == Theme::Glass && self.reduce_transparency => {
                "系统开着「减少透明度」，不上材质（页面用标准背景）".to_string()
            }
            Material::None if self.theme == Theme::Glass => "没上材质（本机不支持或上材质失败），页面用标准背景".to_string(),
            Material::None => "无材质，窗口是标准样式".to_string(),
            m if overlay => format!("已上 {}，标题栏 overlay（顶部让出 {}px）", m.as_str(), self.titlebar_inset),
            m => format!("已上 {}", m.as_str()),
        };
        let mut tail = String::new();
        if let Some(s) = window {
            tail.push_str(&format!("；窗口{}（{}）", s.label(), s.appkit()));
        }
        if self.native_glass {
            tail.push_str("；原生玻璃开关已打开");
        } else if !native_note.is_empty() {
            tail.push_str(&format!("；{native_note}"));
        }
        format!("外观 → {}：{what}{tail} {}", self.theme.as_str(), self.json())
    }
}

/// 壳在本机的能力（启动时算一次）。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Capability {
    pub material: Material,
    pub titlebar_overlay: bool,
    /// 原生玻璃开关（macOS 26+ 且 WKWebView 响应 `_setUseSystemAppearance:`）
    pub native_glass: bool,
}

impl Capability {
    pub fn detect() -> Capability {
        #[allow(unused_mut)]
        let mut material = platform::native_material();
        // 调试构建可强制走别的分支（在 macOS 26 上测 13–25 的 vibrancy 回退、或「本机没有材质」）
        #[cfg(debug_assertions)]
        if let Some(m) = std::env::var("CPM_DESKTOP_SELFTEST_MATERIAL").ok().as_deref().and_then(Material::parse) {
            material = m;
        }
        // 原生玻璃是 macOS 26 的 WebKit 才有的取值：跟着 Liquid Glass 走（强制 vibrancy 时也就等于在模拟 13–25，没有它）
        #[allow(unused_mut)]
        let mut native_glass = material == Material::LiquidGlass && platform::native_glass_available();
        // 调试构建可强制关掉（模拟不响应这个私有选择子的系统）；只能关、不能凭空打开
        #[cfg(debug_assertions)]
        if std::env::var("CPM_DESKTOP_SELFTEST_NATIVE_GLASS").is_ok_and(|v| v == "0") {
            native_glass = false;
        }
        Capability { material, titlebar_overlay: platform::SUPPORTS_TITLEBAR_OVERLAY && material != Material::None, native_glass }
    }

    /// `appearance-v1[,material=<x>][,titlebar=overlay][,native-glass]`
    pub fn features(&self) -> String {
        let mut f = vec!["appearance-v1".to_string()];
        if self.material != Material::None {
            f.push(format!("material={}", self.material.as_str()));
        }
        if self.titlebar_overlay {
            f.push("titlebar=overlay".to_string());
        }
        if self.native_glass {
            f.push(NATIVE_GLASS_FEATURE.to_string());
        }
        f.join(",")
    }
}

// ─── 决策（纯函数，单测覆盖）──────────────────────────────────────────

/// 要不要上原生窗口材质：玻璃档、本机有材质、没开「减少透明度」、这一轮没失败过。
pub fn wants_material(theme: Theme, reduce_transparency: bool, material: Material, failed: bool) -> bool {
    theme == Theme::Glass && !reduce_transparency && material != Material::None && !failed
}

/// 要不要开原生玻璃开关：玻璃档、本机可用、没开「减少透明度」、窗口材质此刻生效、这一轮没开失败过。
/// 要求材质生效：那时窗口外观已按配色固定，开关带来的原生表单控件明暗与配色一致（材质没上成时窗口外观跟随系统，见文件头）；
/// 标准档一律关。
pub fn wants_native_glass(theme: Theme, reduce_transparency: bool, available: bool, material_applied: bool, failed: bool) -> bool {
    theme == Theme::Glass && !reduce_transparency && available && material_applied && !failed
}

/// 窗口外观：上了材质时跟配色明暗（Aqua / DarkAqua）；没上材质 = 原貌（None，由 leave 还原成第一次进 glass 前的样子，
/// 标准档原来跟随系统就还是跟随系统）。
pub fn window_scheme(applied: Material, scheme: Scheme) -> Option<Scheme> {
    (applied != Material::None).then_some(scheme)
}

/// 切了原生玻璃开关之后，当前页面要不要重新加载：只有 sidecar 的界面（http / https）要——已解析的样式表不会按新开关重新解析
/// （开之前被丢掉的 -apple-visual-effect 声明不会回来）。启动页（tauri://）不用原生玻璃，接下来导航到界面时自然按新开关解析，
/// 不能打断它（错误态也画在它上面）。
pub fn reload_after_native_toggle(page_scheme: &str) -> bool {
    matches!(page_scheme, "http" | "https")
}

// ─── shell-state.json ────────────────────────────────────────────────

/// 读上次的生效外观；没有文件 / 读不懂一律 standard（浅色）。老文件只有 theme → 浅色。
pub fn read_state(path: &Path) -> Desired {
    let Some(v) = fs::read_to_string(path).ok().and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok()) else {
        return Desired::STANDARD;
    };
    let Some(theme) = v.get("theme").and_then(|t| t.as_str()).and_then(Theme::parse) else {
        return Desired::STANDARD;
    };
    Desired { theme, scheme: Scheme::from_json(v.get("appearance")) }
}

/// 原子写（先写临时文件再改名）：`{"theme":"glass","appearance":"dark"}`。
pub fn write_state(path: &Path, desired: Desired) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    fs::write(&tmp, format!("{{\"theme\":\"{}\",\"appearance\":\"{}\"}}\n", desired.theme.as_str(), desired.scheme.as_str()))?;
    fs::rename(&tmp, path)
}

// ─── 系统「减少透明度」 ─────────────────────────────────────────────

/// 调试构建的覆盖值：0 = 不覆盖（读系统），1 = 假，2 = 真（CPM_DESKTOP_REDUCE_TRANSPARENCY=0/1，自测也会在运行中翻转它）。
#[cfg(debug_assertions)]
static RT_OVERRIDE: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);

#[cfg(debug_assertions)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn set_reduce_transparency_override(value: Option<bool>) {
    RT_OVERRIDE.store(
        match value {
            None => 0,
            Some(false) => 1,
            Some(true) => 2,
        },
        Ordering::SeqCst,
    );
}

pub fn reduce_transparency() -> bool {
    #[cfg(debug_assertions)]
    match RT_OVERRIDE.load(Ordering::SeqCst) {
        1 => return false,
        2 => return true,
        _ => {}
    }
    platform::reduce_transparency()
}

/// 注册系统设置变化的回调（macOS：NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification，主线程回调；进程内只注册一次）。
pub fn observe_system_changes(on_change: impl Fn() + 'static) {
    platform::observe_accessibility(on_change);
}

// ─── 状态机 ──────────────────────────────────────────────────────────

struct Inner {
    /// 期望外观：sidecar 最近一次报的（启动时 = shell-state.json）
    desired: Desired,
    /// shell-state.json 里现在的值（相同就不重复写盘）
    persisted: Desired,
    /// 原生层此刻实际生效的材质、标题栏是否 overlay
    applied: Material,
    overlay: bool,
    /// 上了材质时窗口外观被设成的明暗（None = 没上材质，窗口外观是原貌）
    window: Option<Scheme>,
    /// 原生玻璃开关此刻开没开
    native: bool,
    /// 原生玻璃开关切换过几次（调试自测判断「页面是不是按当前开关解析的」）
    native_toggles: u64,
    /// 最近一次告诉页面的状态（页面加载完成时重放）
    published: Option<PageState>,
    /// 当前这个期望外观下上材质失败过：不再反复重试（换外观 / 重启才再试），免得每次聚焦都刷一遍错误
    failed: bool,
    /// 当前这个期望外观下开原生玻璃开关失败过（同上）
    native_failed: bool,
}

/// sidecar 报来新外观后的结果。
pub struct DesiredChange {
    pub changed: bool,
    /// 这次写了 shell-state.json（与文件里的值不同）
    pub wrote: bool,
    /// 写 shell-state.json 的结果（值没变就不写，Ok）
    pub persist: io::Result<()>,
}

/// 一次重算的结果。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Reconciled {
    pub state: PageState,
    /// 这次切了原生玻璃开关：当前页面的样式表是按旧开关解析的，要重新加载才生效（main.rs 按 reload_after_native_toggle 决定）
    pub native_toggled: bool,
}

pub struct Appearance {
    capability: Capability,
    state_file: PathBuf,
    inner: Mutex<Inner>,
    /// reconcile 进行中（主线程）：同一线程里重入的窗口事件直接跳过
    busy: AtomicBool,
}

impl Appearance {
    pub fn new(home: &Path) -> Appearance {
        #[cfg(debug_assertions)]
        if let Ok(v) = std::env::var("CPM_DESKTOP_REDUCE_TRANSPARENCY") {
            set_reduce_transparency_override(match v.as_str() {
                "1" | "true" => Some(true),
                "0" | "false" => Some(false),
                _ => None,
            });
        }
        let state_file = home.join(STATE_FILE);
        let persisted = read_state(&state_file);
        Appearance {
            capability: Capability::detect(),
            state_file,
            inner: Mutex::new(Inner {
                desired: persisted,
                persisted,
                applied: Material::None,
                overlay: false,
                window: None,
                native: false,
                native_toggles: 0,
                published: None,
                failed: false,
                native_failed: false,
            }),
            busy: AtomicBool::new(false),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    #[cfg_attr(not(all(debug_assertions, target_os = "macos")), allow(dead_code))]
    pub fn capability(&self) -> Capability {
        self.capability
    }

    pub fn features(&self) -> String {
        self.capability.features()
    }

    pub fn state_file(&self) -> &Path {
        &self.state_file
    }

    pub fn desired(&self) -> Desired {
        self.lock().desired
    }

    #[cfg_attr(not(all(debug_assertions, target_os = "macos")), allow(dead_code))]
    pub fn published(&self) -> Option<PageState> {
        self.lock().published
    }

    /// 原生玻璃开关累计切换次数（调试自测用）。
    #[cfg_attr(not(all(debug_assertions, target_os = "macos")), allow(dead_code))]
    pub fn native_toggles(&self) -> u64 {
        self.lock().native_toggles
    }

    /// sidecar 报来新的生效值：记下，并在与文件里不同时写 shell-state.json（下次启动就按它）。任意线程可调。
    pub fn set_desired(&self, desired: Desired) -> DesiredChange {
        let mut g = self.lock();
        let changed = g.desired != desired;
        if changed {
            g.desired = desired;
            // 换了外观：之前的失败不再作数
            g.failed = false;
            g.native_failed = false;
        }
        let wrote = g.persisted != desired;
        let persist = if wrote {
            let r = write_state(&self.state_file, desired);
            if r.is_ok() {
                g.persisted = desired;
            }
            r
        } else {
            Ok(())
        };
        DesiredChange { changed, wrote, persist }
    }

    /// 主线程：按「期望外观 + 系统减少透明度 + 本机能力」加 / 撤原生材质、改窗口明暗、开关原生玻璃，状态有变化就告诉页面。
    /// 返回此刻的页面状态与这次有没有切原生玻璃开关（重入时返回 None）。
    pub fn reconcile(&self, w: &WebviewWindow<Wry>, why: &str, note: &dyn Fn(&str)) -> Option<Reconciled> {
        if self.busy.swap(true, Ordering::SeqCst) {
            return None;
        }
        let r = self.reconcile_inner(w, why, note);
        self.busy.store(false, Ordering::SeqCst);
        Some(r)
    }

    fn reconcile_inner(&self, w: &WebviewWindow<Wry>, why: &str, note: &dyn Fn(&str)) -> Reconciled {
        let rt = reduce_transparency();
        let (desired, applied, overlay, window, native, failed, native_failed) = {
            let g = self.lock();
            (g.desired, g.applied, g.overlay, g.window, g.native, g.failed, g.native_failed)
        };
        let cap = self.capability;

        // 1) 窗口材质（+ 透明化、窗口明暗、overlay 标题栏）
        let want = wants_material(desired.theme, rt, cap.material, failed);
        let (mut now_applied, mut now_overlay, mut now_window, mut layer_changed) = (applied, overlay, window, false);
        if want && applied == Material::None {
            layer_changed = true;
            match platform::enter(w, cap.material, cap.titlebar_overlay, desired.scheme) {
                Ok(()) => {
                    now_applied = cap.material;
                    now_overlay = cap.titlebar_overlay;
                }
                Err(e) => {
                    note(&format!("外观：上 {} 失败（{e}），按标准界面处理；换一次外观或重启 App 会再试", cap.material.as_str()));
                    platform::leave(w); // 半套状态也清干净
                    self.lock().failed = true;
                    now_applied = Material::None;
                    now_overlay = false;
                }
            }
            now_window = window_scheme(now_applied, desired.scheme);
        } else if !want && applied != Material::None {
            platform::leave(w);
            now_applied = Material::None;
            now_overlay = false;
            now_window = None;
            layer_changed = true;
        } else if let Some(target) = window_scheme(now_applied, desired.scheme).filter(|s| now_window != Some(*s)) {
            // 玻璃生效中只换了配色明暗：只改窗口外观（材质视图、透明化、标题栏都不动）
            platform::set_window_scheme(w, target);
            now_window = Some(target);
            layer_changed = true;
        }

        // 2) 原生玻璃开关（页面元素的系统 Liquid Glass）
        let want_native = wants_native_glass(desired.theme, rt, cap.native_glass, now_applied != Material::None, native_failed);
        let mut now_native = native;
        let mut native_toggled = false;
        if want_native != native {
            match platform::set_native_glass(w, want_native) {
                Ok(()) => {
                    now_native = want_native;
                    native_toggled = true;
                }
                Err(e) if want_native => {
                    // 按关着处理：页面里 @supports 不成立，自动用 CSS 画的玻璃
                    note(&format!("外观：打开原生玻璃开关失败（{e}），页面用 CSS 画的玻璃；换一次外观或重启 App 会再试"));
                    self.lock().native_failed = true;
                }
                Err(e) => note(&format!("外观：关闭原生玻璃开关失败（{e}），下次重算再试")),
            }
        }
        let native_note = if now_native || desired.theme != Theme::Glass || rt {
            ""
        } else if !cap.native_glass {
            "原生玻璃不可用（需要 macOS 26+ 的 WebKit），页面用 CSS 画的玻璃"
        } else if now_applied == Material::None {
            "窗口材质没上成，原生玻璃开关也不开（窗口外观是原貌、跟随系统），页面用 CSS 画的玻璃"
        } else {
            "原生玻璃开关没打开，页面用 CSS 画的玻璃"
        };

        let inset = if now_overlay { platform::titlebar_inset(w) } else { 0 };
        let state = PageState {
            theme: desired.theme,
            material: now_applied,
            titlebar_inset: inset,
            reduce_transparency: rt,
            scheme: desired.scheme,
            native_glass: now_native,
        };
        let publish = {
            let mut g = self.lock();
            g.applied = now_applied;
            g.overlay = now_overlay;
            g.window = now_window;
            g.native = now_native;
            if native_toggled {
                g.native_toggles += 1;
            }
            let publish = layer_changed || native_toggled || g.published != Some(state);
            if publish {
                g.published = Some(state);
            }
            publish
        };
        if publish {
            note(&format!("{}（{why}）", state.describe(now_overlay, now_window, native_note)));
            self.publish(w, state);
        }
        Reconciled { state, native_toggled }
    }

    /// 主线程：窗口尺寸 / 全屏变化时，overlay 标题栏的高度可能变（全屏时标题栏收起 → 0），变了才重新告诉页面。
    pub fn refresh_inset(&self, w: &WebviewWindow<Wry>, note: &dyn Fn(&str)) {
        if self.busy.load(Ordering::SeqCst) {
            return;
        }
        let (overlay, published) = {
            let g = self.lock();
            (g.overlay, g.published)
        };
        let Some(old) = published else { return };
        if !overlay {
            return;
        }
        let inset = platform::titlebar_inset(w);
        if inset == old.titlebar_inset {
            return;
        }
        let state = PageState { titlebar_inset: inset, ..old };
        self.lock().published = Some(state);
        note(&format!("外观：标题栏高度 {}px → {}px（窗口尺寸 / 全屏变化）", old.titlebar_inset, inset));
        self.publish(w, state);
    }

    /// 页面加载完成（含启动页）：把最近一次状态重放进新文档。
    pub fn replay(&self, w: &WebviewWindow<Wry>) {
        if let Some(state) = self.lock().published {
            let _ = w.eval(state.eval_js());
        }
    }

    fn publish(&self, w: &WebviewWindow<Wry>, state: PageState) {
        let _ = w.eval(state.eval_js());
        platform::install_doc_start(w, state.doc_start_js());
    }
}

// ─── macOS ───────────────────────────────────────────────────────────

#[cfg(target_os = "macos")]
pub mod platform {
    use std::cell::RefCell;
    use std::ptr::NonNull;
    use std::sync::mpsc;

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::NSObjectProtocol;
    use objc2::{msg_send, sel, ClassType, MainThreadMarker};
    use objc2_app_kit::{
        NSAppKitVersionNumber, NSAppearance, NSAppearanceCustomization, NSAppearanceNameAqua, NSAppearanceNameDarkAqua, NSColor,
        NSWindow, NSWindowStyleMask, NSWindowTitleVisibility, NSWorkspace, NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification,
    };
    use objc2_foundation::{ns_string, NSNotification, NSNumber, NSObjectNSKeyValueCoding, NSOperationQueue, NSString};
    use objc2_web_kit::{WKUserContentController, WKUserScript, WKUserScriptInjectionTime, WKWebView};
    use tauri::{WebviewWindow, Wry};
    use window_vibrancy::{LiquidGlassOptions, NSGlassEffectViewStyle};

    use super::{Material, Scheme, DOC_START_MARKER};

    pub const SUPPORTS_TITLEBAR_OVERLAY: bool = true;
    /// window-vibrancy 0.8 给材质视图打的 tag（NSGlassEffectViewTagged / NSVisualEffectViewTagged）
    pub const GLASS_VIEW_TAG: isize = 96945937;
    pub const VIBRANCY_VIEW_TAG: isize = 91376254;
    /// NSGlassEffectView 从 AppKit 2685（macOS 26）起才有；window-vibrancy 用的是同一个门槛
    const APPKIT_LIQUID_GLASS: f64 = 2685.0;
    /// NSVisualEffectMaterial::UnderWindowBackground 需要 10.14（AppKit 1671）
    const APPKIT_VIBRANCY: f64 = 1671.0;

    /// 第一次进 glass 前记下的窗口原貌：撤销时逐项还原（standard 与没有这个功能时一致）。
    struct Original {
        opaque: bool,
        background: Retained<NSColor>,
        style_mask: NSWindowStyleMask,
        titlebar_transparent: bool,
        title_visibility: NSWindowTitleVisibility,
        appearance: Option<Retained<NSAppearance>>,
        draws_background: bool,
    }

    thread_local! {
        static ORIGINAL: RefCell<Option<Original>> = const { RefCell::new(None) };
    }

    pub fn appkit_version() -> f64 {
        // SAFETY: AppKit 导出的只读全局
        unsafe { NSAppKitVersionNumber }
    }

    pub fn native_material() -> Material {
        let v = appkit_version();
        if v >= APPKIT_LIQUID_GLASS {
            Material::LiquidGlass
        } else if v >= APPKIT_VIBRANCY {
            Material::Vibrancy
        } else {
            Material::None
        }
    }

    pub fn reduce_transparency() -> bool {
        NSWorkspace::sharedWorkspace().accessibilityDisplayShouldReduceTransparency()
    }

    pub fn observe_accessibility(on_change: impl Fn() + 'static) {
        let center = NSWorkspace::sharedWorkspace().notificationCenter();
        let block = RcBlock::new(move |_n: NonNull<NSNotification>| on_change());
        // SAFETY: 名字是 AppKit 导出的常量；主队列回调 = 主线程
        let token = unsafe {
            center.addObserverForName_object_queue_usingBlock(
                Some(NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification),
                None,
                Some(&NSOperationQueue::mainQueue()),
                &block,
            )
        };
        // 观察者跟进程同寿
        std::mem::forget(token);
    }

    /// 调试构建的自测用：在进程内发一次「减少透明度」变化通知，走和系统设置变化同一条路径。
    #[cfg(debug_assertions)]
    pub fn post_accessibility_change() {
        let center = NSWorkspace::sharedWorkspace().notificationCenter();
        // SAFETY: 名字是 AppKit 导出的常量；object 为空
        unsafe { center.postNotificationName_object(NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification, None) };
    }

    /// 拿到 NSWindow / WKWebView / WKUserContentController 在主线程上执行 f。
    /// 在主线程上调用时 Tauri 的 with_webview 同步执行（立即拿到结果）；在其它线程（只有调试自测这么用）调用时
    /// 投递到主线程并最多等 5 秒——主线程此时不能反过来等调用方。
    pub fn with_views<T: Send + 'static>(
        w: &WebviewWindow<Wry>,
        f: impl FnOnce(&NSWindow, &WKWebView, &WKUserContentController, MainThreadMarker) -> T + Send + 'static,
    ) -> Option<T> {
        let (tx, rx) = mpsc::channel();
        let _ = w.with_webview(move |pv| {
            let Some(mtm) = MainThreadMarker::new() else { return };
            let win = pv.ns_window() as *const NSWindow;
            let wk = pv.inner() as *const WKWebView;
            let ctl = pv.controller() as *const WKUserContentController;
            if win.is_null() || wk.is_null() || ctl.is_null() {
                return;
            }
            // SAFETY: 三个对象由 wry 持有、与主窗口同寿；这里在主线程上同步使用，不越过这个闭包
            let _ = tx.send(f(unsafe { &*win }, unsafe { &*wk }, unsafe { &*ctl }, mtm));
        });
        if MainThreadMarker::new().is_some() {
            rx.try_recv().ok()
        } else {
            rx.recv_timeout(std::time::Duration::from_secs(5)).ok()
        }
    }

    fn no_views() -> String {
        "拿不到主窗口的 NSWindow / WKWebView（不在主线程？）".to_string()
    }

    /// content view 的直接子视图里带这个 tag 的个数。
    pub fn tagged_count(win: &NSWindow, tag: isize) -> usize {
        win.contentView().map_or(0, |content| content.subviews().iter().filter(|v| v.tag() == tag).count())
    }

    /// 上材质：材质视图插在 WKWebView 下面 → 窗口透明化（外观按配色明暗）→ overlay 标题栏。已经有材质视图就不重复加。
    pub fn enter(w: &WebviewWindow<Wry>, material: Material, overlay: bool, scheme: Scheme) -> Result<(), String> {
        let tag = match material {
            Material::LiquidGlass => GLASS_VIEW_TAG,
            Material::Vibrancy => VIBRANCY_VIEW_TAG,
            other => return Err(format!("macOS 上没有 {} 这种材质", other.as_str())),
        };
        let present = with_views(w, move |win, _, _, _| tagged_count(win, tag) > 0).ok_or_else(no_views)?;
        if !present {
            let applied = match material {
                // 只用默认的「兄弟视图插在下面」，不传 content_view（见文件头：挪 WKWebView 会让打包态崩溃）
                Material::LiquidGlass => window_vibrancy::apply_liquid_glass(
                    w,
                    LiquidGlassOptions::new(NSGlassEffectViewStyle::Regular).radius(0.0).opaque(false),
                ),
                _ => window_vibrancy::apply_vibrancy(
                    w,
                    window_vibrancy::NSVisualEffectMaterial::UnderWindowBackground,
                    Some(window_vibrancy::NSVisualEffectState::FollowsWindowActiveState),
                    None,
                ),
            };
            applied.map_err(|e| e.to_string())?;
        }
        with_views(w, move |win, wk, _, _| {
            snapshot_original(win, wk);
            make_transparent(win, wk, scheme);
            if overlay {
                overlay_titlebar(win);
            }
        })
        .ok_or_else(no_views)
    }

    /// 撤材质：标题栏 / WKWebView / 窗口逐项还原成原貌，再拿掉材质视图（两种都清，最多各清几次防重复）。
    pub fn leave(w: &WebviewWindow<Wry>) {
        let _ = with_views(w, |win, wk, _, _| restore_original(win, wk));
        for _ in 0..4 {
            if !matches!(window_vibrancy::clear_liquid_glass(w), Ok(true)) {
                break;
            }
        }
        for _ in 0..4 {
            if !matches!(window_vibrancy::clear_vibrancy(w), Ok(true)) {
                break;
            }
        }
    }

    /// 玻璃生效中换了配色明暗：只改窗口外观（窗口玻璃、红绿灯、原生控件跟着变浅 / 变深）。
    pub fn set_window_scheme(w: &WebviewWindow<Wry>, scheme: Scheme) {
        let _ = with_views(w, move |win, _, _, _| set_appearance(win, scheme));
    }

    fn set_appearance(win: &NSWindow, scheme: Scheme) {
        // SAFETY: AppKit 导出的外观名常量
        let name = unsafe {
            match scheme {
                Scheme::Light => NSAppearanceNameAqua,
                Scheme::Dark => NSAppearanceNameDarkAqua,
            }
        };
        if let Some(appearance) = NSAppearance::appearanceNamed(name) {
            win.setAppearance(Some(&appearance));
        }
    }

    /// 本机 WKWebView 有没有原生玻璃开关（类级别查：启动算能力时还没有 WKWebView 实例；开之前仍按实例再查一次）。
    pub fn native_glass_available() -> bool {
        WKWebView::class().responds_to(sel!(_setUseSystemAppearance:))
    }

    /// 开 / 关原生玻璃开关（私有 `-[WKWebView _setUseSystemAppearance:]`，先查 respondsToSelector）。
    pub fn set_native_glass(w: &WebviewWindow<Wry>, on: bool) -> Result<(), String> {
        with_views(w, move |_, wk, _, _| set_use_system_appearance(wk, on)).unwrap_or_else(|| Err(no_views()))
    }

    fn set_use_system_appearance(wk: &WKWebView, on: bool) -> Result<(), String> {
        if !wk.respondsToSelector(sel!(_setUseSystemAppearance:)) {
            return Err("WKWebView 不响应 _setUseSystemAppearance:".to_string());
        }
        // SAFETY: 上面确认过响应这个选择子；签名是 -(void)_setUseSystemAppearance:(BOOL)，objc2 把 bool 按 BOOL 传
        unsafe {
            let _: () = msg_send![wk, _setUseSystemAppearance: on];
        }
        Ok(())
    }

    /// 原生玻璃开关此刻的值（私有 getter `_useSystemAppearance`；读不到为 None）。调试自测断言用。
    #[cfg(debug_assertions)]
    pub fn native_glass_on(wk: &WKWebView) -> Option<bool> {
        if !wk.respondsToSelector(sel!(_useSystemAppearance)) {
            return None;
        }
        // SAFETY: 上面确认过响应这个选择子；BOOL 返回值
        Some(unsafe { msg_send![wk, _useSystemAppearance] })
    }

    /// 窗口此刻设的外观名（NSAppearanceNameAqua / NSAppearanceNameDarkAqua；None = 没设，跟随系统）。调试自测用。
    #[cfg(debug_assertions)]
    pub fn window_appearance_name(win: &NSWindow) -> Option<String> {
        win.appearance().map(|a| a.name().to_string())
    }

    /// 期望的外观名（与 window_appearance_name 比对）。调试自测用。
    #[cfg(debug_assertions)]
    pub fn appearance_name_for(scheme: Scheme) -> String {
        // SAFETY: AppKit 导出的外观名常量
        unsafe {
            match scheme {
                Scheme::Light => NSAppearanceNameAqua.to_string(),
                Scheme::Dark => NSAppearanceNameDarkAqua.to_string(),
            }
        }
    }

    /// overlay 标题栏此刻的高度（窗口高度 − 内容布局区顶边；全屏时标题栏收起为 0）。
    pub fn titlebar_inset(w: &WebviewWindow<Wry>) -> u32 {
        with_views(w, |win, _, _, _| {
            let frame = win.frame();
            let layout = win.contentLayoutRect();
            let top = layout.origin.y + layout.size.height;
            (frame.size.height - top).max(0.0).ceil() as u32
        })
        .unwrap_or(0)
    }

    /// 文档开始脚本：只保留一条自己的（按标记识别，其余脚本原样按原顺序放回），下一次页面加载起生效。
    pub fn install_doc_start(w: &WebviewWindow<Wry>, js: String) {
        let _ = with_views(w, move |_, _, ctl, mtm| {
            let marker = NSString::from_str(DOC_START_MARKER);
            // SAFETY: 都是 WKUserContentController / WKUserScript 的公开 API，主线程调用
            unsafe {
                let scripts = ctl.userScripts();
                if scripts.iter().any(|s| s.source().hasPrefix(&marker)) {
                    let keep: Vec<Retained<WKUserScript>> = scripts.iter().filter(|s| !s.source().hasPrefix(&marker)).collect();
                    ctl.removeAllUserScripts();
                    for s in &keep {
                        ctl.addUserScript(s);
                    }
                }
                let script = WKUserScript::initWithSource_injectionTime_forMainFrameOnly(
                    mtm.alloc::<WKUserScript>(),
                    &NSString::from_str(&js),
                    WKUserScriptInjectionTime::AtDocumentStart,
                    true,
                );
                ctl.addUserScript(&script);
            }
        });
    }

    /// WKWebView 是否画默认白底（私有 `_drawsBackground`；读不到按「画」）。
    pub fn draws_background(wk: &WKWebView) -> bool {
        if !wk.respondsToSelector(sel!(_drawsBackground)) {
            return true;
        }
        // SAFETY: 上面确认过响应这个选择子；BOOL 返回值
        unsafe { msg_send![wk, _drawsBackground] }
    }

    /// 桌宠窗口（src/pet.rs）也用它让 WKWebView 不画白底。
    pub(crate) fn set_draws_background(wk: &WKWebView, draws: bool) {
        let value = NSNumber::numberWithBool(draws);
        // SAFETY: 私有 KVC 键 drawsBackground（wry 的 transparent / set_background_color 用的就是它），值是 NSNumber
        unsafe { wk.setValue_forKey(Some(&value), ns_string!("drawsBackground")) };
    }

    fn snapshot_original(win: &NSWindow, wk: &WKWebView) {
        ORIGINAL.with(|o| {
            let mut o = o.borrow_mut();
            if o.is_none() {
                *o = Some(Original {
                    opaque: win.isOpaque(),
                    background: win.backgroundColor(),
                    style_mask: win.styleMask(),
                    titlebar_transparent: win.titlebarAppearsTransparent(),
                    title_visibility: win.titleVisibility(),
                    appearance: win.appearance(),
                    draws_background: draws_background(wk),
                });
            }
        });
    }

    fn make_transparent(win: &NSWindow, wk: &WKWebView, scheme: Scheme) {
        win.setOpaque(false);
        win.setBackgroundColor(Some(&NSColor::clearColor()));
        // 玻璃跟随窗口外观：按配色明暗固定成 Aqua / DarkAqua——系统深色 + 浅色配色时不出现「深色玻璃 + 深色字」，反之亦然
        set_appearance(win, scheme);
        set_draws_background(wk, false);
        // 回弹滚动露出的区域也透出玻璃（默认是系统灰）
        // SAFETY: 公开 API（macOS 12+），主线程
        unsafe { wk.setUnderPageBackgroundColor(Some(&NSColor::clearColor())) };
        win.invalidateShadow();
    }

    fn overlay_titlebar(win: &NSWindow) {
        let mask = win.styleMask();
        if !mask.contains(NSWindowStyleMask::FullSizeContentView) {
            keep_first_responder(win, || win.setStyleMask(mask | NSWindowStyleMask::FullSizeContentView));
        }
        win.setTitlebarAppearsTransparent(true);
        win.setTitleVisibility(NSWindowTitleVisibility::Hidden);
    }

    fn restore_original(win: &NSWindow, wk: &WKWebView) {
        ORIGINAL.with(|o| {
            let o = o.borrow();
            let Some(o) = o.as_ref() else { return };
            set_draws_background(wk, o.draws_background);
            // SAFETY: nil = 恢复 WebKit 的默认值（我们只在 glass 时改过它）
            unsafe { wk.setUnderPageBackgroundColor(None) };
            win.setTitleVisibility(o.title_visibility);
            win.setTitlebarAppearsTransparent(o.titlebar_transparent);
            if win.styleMask() != o.style_mask {
                keep_first_responder(win, || win.setStyleMask(o.style_mask));
            }
            win.setAppearance(o.appearance.as_deref());
            win.setBackgroundColor(Some(&o.background));
            win.setOpaque(o.opaque);
        });
        win.invalidateShadow();
    }

    /// 改 styleMask 可能让 AppKit 重排视图、丢掉第一响应者（WKWebView 就收不到键盘了）：改完放回去。
    fn keep_first_responder(win: &NSWindow, f: impl FnOnce()) {
        let before = win.firstResponder();
        f();
        if let Some(before) = before {
            let same = win.firstResponder().is_some_and(|now| Retained::as_ptr(&now) == Retained::as_ptr(&before));
            if !same {
                let _ = win.makeFirstResponder(Some(&before));
            }
        }
    }

    /// 自测用：与原貌逐项对比，返回不一致的项（还没进过 glass = 没有原貌可比，返回 None）。
    #[cfg(debug_assertions)]
    pub fn original_mismatches(win: &NSWindow, wk: &WKWebView) -> Option<Vec<String>> {
        ORIGINAL.with(|o| {
            let o = o.borrow();
            let o = o.as_ref()?;
            let mut bad = Vec::new();
            if win.isOpaque() != o.opaque {
                bad.push(format!("isOpaque={} 原={}", win.isOpaque(), o.opaque));
            }
            if !win.backgroundColor().isEqual(Some(&o.background)) {
                bad.push("backgroundColor 与原来不同".to_string());
            }
            if win.styleMask() != o.style_mask {
                bad.push(format!("styleMask={:?} 原={:?}", win.styleMask(), o.style_mask));
            }
            if win.titlebarAppearsTransparent() != o.titlebar_transparent {
                bad.push(format!("titlebarAppearsTransparent={}", win.titlebarAppearsTransparent()));
            }
            if win.titleVisibility() != o.title_visibility {
                bad.push(format!("titleVisibility={:?}", win.titleVisibility()));
            }
            let now = win.appearance().map(|a| a.name().to_string());
            let was = o.appearance.as_ref().map(|a| a.name().to_string());
            if now != was {
                bad.push(format!("appearance={now:?} 原={was:?}"));
            }
            if draws_background(wk) != o.draws_background {
                bad.push(format!("drawsBackground={}", draws_background(wk)));
            }
            Some(bad)
        })
    }
}

// ─── Windows ─────────────────────────────────────────────────────────

#[cfg(windows)]
pub mod platform {
    use tauri::window::Color;
    use tauri::{WebviewWindow, Wry};

    use super::{Material, Scheme};

    /// Windows 不切 overlay 标题栏（系统标题栏照旧，页面不用让位）
    pub const SUPPORTS_TITLEBAR_OVERLAY: bool = false;

    /// Windows 暂不上原生材质，一律报 none（页面走 CSS 画的玻璃：不透明的环境光底，与浏览器里一致）。
    ///
    /// 0.2.55 真机实测（Windows 11）：这里曾按系统版本报 mica / acrylic，`enter` 也把 WebView2 背景设成全透明，
    /// 但主窗口创建时不是透明窗口（tauri.conf.json 不开 transparent——macOS 的 standard 要逐像素不变，透明化只在
    /// macOS 上运行时做；Windows 没有对应的运行时切换），Mica 只画到了标题栏，客户区背后是黑的——页面按「原生材质」
    /// 把 html/body 变透明、只留一层暖白雾，叠在黑底上就成了整窗发灰发脏的中灰（截图实测 ≈ #9C9BA0）。
    /// 要真用 Mica：主窗口得在创建时就是透明窗口（WS_EX_NOREDIRECTIONBITMAP），standard 时页面自己画不透明底，
    /// 还要按配色明暗设 DWMWA_USE_IMMERSIVE_DARK_MODE——没有 Windows 机器实测前不开。
    /// 下面的 `enter` / `leave`（Mica / Acrylic）保留给那一步；`windows_version` 判断见 git 历史。
    pub fn native_material() -> Material {
        Material::None
    }

    /// 「设置 → 个性化 → 颜色 → 透明效果」关掉 = 减少透明度（读不到按开着透明效果处理）。
    pub fn reduce_transparency() -> bool {
        use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
        let key: Vec<u16> = "Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize\0".encode_utf16().collect();
        let name: Vec<u16> = "EnableTransparency\0".encode_utf16().collect();
        let mut value: u32 = 1;
        let mut size = std::mem::size_of::<u32>() as u32;
        // SAFETY: 两个以 NUL 结尾的 UTF-16 串；输出缓冲区是一个 u32
        let rc = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                key.as_ptr(),
                name.as_ptr(),
                RRF_RT_REG_DWORD,
                std::ptr::null_mut(),
                (&mut value as *mut u32).cast(),
                &mut size,
            )
        };
        rc == 0 && value == 0
    }

    pub fn observe_accessibility(_on_change: impl Fn() + 'static) {
        // Windows 没有对应的进程内通知：靠窗口聚焦时重查（main.rs 的 Focused 事件）
    }

    /// 现在走不到（native_material 恒为 None，原因见上）。明暗（`_scheme`）暂不跟配色：Mica 跟随系统、Acrylic 固定浅色半透明底。
    pub fn enter(w: &WebviewWindow<Wry>, material: Material, _overlay: bool, _scheme: Scheme) -> Result<(), String> {
        let applied = match material {
            Material::Mica => window_vibrancy::apply_mica(w, None),
            // 浅色半透明底（与界面暖白一致）
            Material::Acrylic => window_vibrancy::apply_acrylic(w, Some((245, 244, 239, 160))),
            other => return Err(format!("Windows 上没有 {} 这种材质", other.as_str())),
        };
        applied.map_err(|e| e.to_string())?;
        // WebView2 背景全透明（只认 alpha 0 或 255），页面没画的地方透出材质
        w.set_background_color(Some(Color(0, 0, 0, 0))).map_err(|e| e.to_string())
    }

    pub fn leave(w: &WebviewWindow<Wry>) {
        let _ = window_vibrancy::clear_mica(w);
        let _ = window_vibrancy::clear_acrylic(w);
        // None = 窗口默认背景 + WebView2 默认白底（与创建时一致）
        let _ = w.set_background_color(None);
    }

    /// 明暗暂不跟配色（见 enter）。
    pub fn set_window_scheme(_w: &WebviewWindow<Wry>, _scheme: Scheme) {}

    /// WebView2 没有 WKWebView `_setUseSystemAppearance:` 的等价物：页面一律用 CSS 画的玻璃（Chromium 还能做边缘折射）。
    pub fn native_glass_available() -> bool {
        false
    }

    pub fn set_native_glass(_w: &WebviewWindow<Wry>, _on: bool) -> Result<(), String> {
        Err("WebView2 没有原生玻璃开关".into())
    }

    pub fn titlebar_inset(_w: &WebviewWindow<Wry>) -> u32 {
        0
    }

    pub fn install_doc_start(_w: &WebviewWindow<Wry>, _js: String) {
        // WebView2 的 AddScriptToExecuteOnDocumentCreated 需要 COM 回调，这里不做：页面加载完成时的重放已覆盖契约
    }
}

// ─── 其它平台（不出包，只保证能编译）────────────────────────────────

#[cfg(not(any(target_os = "macos", windows)))]
pub mod platform {
    use tauri::{WebviewWindow, Wry};

    use super::{Material, Scheme};

    pub const SUPPORTS_TITLEBAR_OVERLAY: bool = false;

    pub fn native_material() -> Material {
        Material::None
    }

    pub fn reduce_transparency() -> bool {
        false
    }

    pub fn observe_accessibility(_on_change: impl Fn() + 'static) {}

    pub fn enter(_w: &WebviewWindow<Wry>, _material: Material, _overlay: bool, _scheme: Scheme) -> Result<(), String> {
        Err("本平台没有原生材质".into())
    }

    pub fn leave(_w: &WebviewWindow<Wry>) {}

    pub fn set_window_scheme(_w: &WebviewWindow<Wry>, _scheme: Scheme) {}

    pub fn native_glass_available() -> bool {
        false
    }

    pub fn set_native_glass(_w: &WebviewWindow<Wry>, _on: bool) -> Result<(), String> {
        Err("本平台没有原生玻璃开关".into())
    }

    pub fn titlebar_inset(_w: &WebviewWindow<Wry>) -> u32 {
        0
    }

    pub fn install_doc_start(_w: &WebviewWindow<Wry>, _js: String) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    const GLASS_LIGHT: Desired = Desired { theme: Theme::Glass, scheme: Scheme::Light };
    const GLASS_DARK: Desired = Desired { theme: Theme::Glass, scheme: Scheme::Dark };

    #[test]
    fn line_parsing_v1_and_v2() {
        // v1 的老 sidecar：只有 theme → 浅色
        assert_eq!(parse_line(r#"{"theme":"glass"}"#), Ok(GLASS_LIGHT));
        assert_eq!(parse_line(r#" {"theme":"standard","extra":1} "#), Ok(Desired::STANDARD));
        // v2
        assert_eq!(parse_line(r#"{"theme":"glass","appearance":"dark"}"#), Ok(GLASS_DARK));
        assert_eq!(parse_line(r#"{"theme":"glass","appearance":"light"}"#), Ok(GLASS_LIGHT));
        assert_eq!(
            parse_line(r#"{"theme":"standard","appearance":"dark"}"#),
            Ok(Desired { theme: Theme::Standard, scheme: Scheme::Dark })
        );
        // 明暗看不懂 / 不是字符串 → 浅色（不因此拒掉整行）
        assert_eq!(parse_line(r#"{"theme":"glass","appearance":"dim"}"#), Ok(GLASS_LIGHT));
        assert_eq!(parse_line(r#"{"theme":"glass","appearance":true}"#), Ok(GLASS_LIGHT));
        assert_eq!(parse_line(r#"{"theme":"glass","appearance":null}"#), Ok(GLASS_LIGHT));
        // theme 看不懂才报错
        assert!(parse_line(r#"{"theme":"neon"}"#).is_err());
        assert!(parse_line(r#"{"mode":"glass"}"#).is_err());
        assert!(parse_line(r#"{"appearance":"dark"}"#).is_err());
        assert!(parse_line("glass").is_err());
    }

    #[test]
    fn page_state_js_is_contract_verbatim() {
        let s = PageState {
            theme: Theme::Glass,
            material: Material::LiquidGlass,
            titlebar_inset: 28,
            reduce_transparency: false,
            scheme: Scheme::Dark,
            native_glass: true,
        };
        assert_eq!(
            s.eval_js(),
            r#"window.__CPM_SHELL_APPEARANCE__={"theme":"glass","material":"liquid-glass","titlebarInset":28,"reduceTransparency":false,"appearance":"dark","nativeGlass":true};window.dispatchEvent(new CustomEvent('cpm-shell-appearance',{detail:window.__CPM_SHELL_APPEARANCE__}));"#
        );
        let n = PageState {
            theme: Theme::Glass,
            material: Material::None,
            titlebar_inset: 0,
            reduce_transparency: true,
            scheme: Scheme::Light,
            native_glass: false,
        };
        assert_eq!(
            n.json(),
            r#"{"theme":"glass","material":"none","titlebarInset":0,"reduceTransparency":true,"appearance":"light","nativeGlass":false}"#
        );
        // v1 的四个字段原样在前（老页面按前缀读也不受影响）
        assert!(n.json().starts_with(r#"{"theme":"glass","material":"none","titlebarInset":0,"reduceTransparency":true,"#));
        assert!(n.doc_start_js().starts_with(DOC_START_MARKER));
        assert!(n.doc_start_js().ends_with(
            r#"window.__CPM_SHELL_APPEARANCE__={"theme":"glass","material":"none","titlebarInset":0,"reduceTransparency":true,"appearance":"light","nativeGlass":false};"#
        ));
    }

    #[test]
    fn describe_keeps_v1_log_prefixes() {
        let s = PageState {
            theme: Theme::Glass,
            material: Material::LiquidGlass,
            titlebar_inset: 32,
            reduce_transparency: false,
            scheme: Scheme::Dark,
            native_glass: true,
        };
        let line = s.describe(true, Some(Scheme::Dark), "");
        assert!(line.starts_with("外观 → glass：已上 liquid-glass，标题栏 overlay（顶部让出 32px）；窗口深色（DarkAqua）；原生玻璃开关已打开 {"), "{line}");
        let standard = PageState { theme: Theme::Standard, material: Material::None, titlebar_inset: 0, native_glass: false, scheme: Scheme::Light, ..s };
        assert!(standard.describe(false, None, "").starts_with("外观 → standard：无材质，窗口是标准样式 {"));
        let off = PageState { native_glass: false, ..s };
        assert!(off.describe(true, Some(Scheme::Light), "原生玻璃不可用").contains("；窗口浅色（Aqua）；原生玻璃不可用 {"));
    }

    #[test]
    fn features_string() {
        let mac26 = Capability { material: Material::LiquidGlass, titlebar_overlay: true, native_glass: true };
        assert_eq!(mac26.features(), "appearance-v1,material=liquid-glass,titlebar=overlay,native-glass");
        let mac26_no_spi = Capability { native_glass: false, ..mac26 };
        assert_eq!(mac26_no_spi.features(), "appearance-v1,material=liquid-glass,titlebar=overlay");
        let mac15 = Capability { material: Material::Vibrancy, titlebar_overlay: true, native_glass: false };
        assert_eq!(mac15.features(), "appearance-v1,material=vibrancy,titlebar=overlay");
        let win11 = Capability { material: Material::Mica, titlebar_overlay: false, native_glass: false };
        assert_eq!(win11.features(), "appearance-v1,material=mica");
        let none = Capability { material: Material::None, titlebar_overlay: false, native_glass: false };
        assert_eq!(none.features(), "appearance-v1");
    }

    #[test]
    fn material_decision() {
        assert!(wants_material(Theme::Glass, false, Material::LiquidGlass, false));
        assert!(wants_material(Theme::Glass, false, Material::Vibrancy, false));
        assert!(!wants_material(Theme::Standard, false, Material::LiquidGlass, false));
        assert!(!wants_material(Theme::Glass, true, Material::LiquidGlass, false), "减少透明度开着不上");
        assert!(!wants_material(Theme::Glass, false, Material::None, false), "本机没有材质");
        assert!(!wants_material(Theme::Glass, false, Material::LiquidGlass, true), "这一轮失败过不重试");
    }

    #[test]
    fn native_glass_decision() {
        assert!(wants_native_glass(Theme::Glass, false, true, true, false));
        // 标准档一律关（红线：标准档与原来逐像素一致）
        assert!(!wants_native_glass(Theme::Standard, false, true, true, false));
        assert!(!wants_native_glass(Theme::Standard, false, true, false, false));
        assert!(!wants_native_glass(Theme::Standard, true, true, false, false));
        // 减少透明度、本机不可用、失败过都关
        assert!(!wants_native_glass(Theme::Glass, true, true, true, false));
        assert!(!wants_native_glass(Theme::Glass, false, false, true, false));
        assert!(!wants_native_glass(Theme::Glass, false, true, true, true));
        // 窗口材质没上成（窗口外观是原貌、跟随系统）也关：免得系统深色下浅色配色的页面冒出深色表单控件
        assert!(!wants_native_glass(Theme::Glass, false, true, false, false));
    }

    #[test]
    fn window_scheme_follows_palette_only_with_material() {
        assert_eq!(window_scheme(Material::LiquidGlass, Scheme::Dark), Some(Scheme::Dark));
        assert_eq!(window_scheme(Material::LiquidGlass, Scheme::Light), Some(Scheme::Light));
        assert_eq!(window_scheme(Material::Vibrancy, Scheme::Dark), Some(Scheme::Dark));
        // 没上材质（标准档 / 减少透明度 / 失败）= 原貌：不碰窗口外观
        assert_eq!(window_scheme(Material::None, Scheme::Dark), None);
        assert_eq!(window_scheme(Material::None, Scheme::Light), None);
    }

    #[test]
    fn reload_only_on_sidecar_pages() {
        assert!(reload_after_native_toggle("http"));
        assert!(reload_after_native_toggle("https"));
        assert!(!reload_after_native_toggle("tauri"), "启动页不重载");
        assert!(!reload_after_native_toggle("about"));
        assert!(!reload_after_native_toggle(""));
    }

    #[test]
    fn scheme_parsing() {
        let dark = serde_json::json!("dark");
        let light = serde_json::json!("light");
        let other = serde_json::json!(1);
        assert_eq!(Scheme::from_json(Some(&dark)), Scheme::Dark);
        assert_eq!(Scheme::from_json(Some(&light)), Scheme::Light);
        assert_eq!(Scheme::from_json(Some(&other)), Scheme::Light);
        assert_eq!(Scheme::from_json(None), Scheme::Light);
        assert_eq!(GLASS_DARK.describe(), "glass（深色配色）");
    }

    #[test]
    fn state_file_roundtrip() {
        let dir = std::env::temp_dir().join(format!("cpm-shell-state-test-{}", std::process::id()));
        let file = dir.join(STATE_FILE);
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(read_state(&file), Desired::STANDARD);
        write_state(&file, GLASS_DARK).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "{\"theme\":\"glass\",\"appearance\":\"dark\"}\n");
        assert_eq!(read_state(&file), GLASS_DARK);
        // v1 写的老文件：只有 theme → 浅色
        fs::write(&file, "{\"theme\":\"glass\"}\n").unwrap();
        assert_eq!(read_state(&file), GLASS_LIGHT);
        fs::write(&file, "{\"theme\":\"neon\",\"appearance\":\"dark\"}").unwrap();
        assert_eq!(read_state(&file), Desired::STANDARD);
        fs::write(&file, "garbage").unwrap();
        assert_eq!(read_state(&file), Desired::STANDARD);
        let _ = fs::remove_dir_all(&dir);
    }
}
