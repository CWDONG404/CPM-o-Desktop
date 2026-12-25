//! 桌宠（Desktop Pet）的壳侧：桌宠窗口、光标流与鼠标穿透、页面命令、原生右键菜单、pet-state.json、主窗口联动
//! （唯一契约 docs/desktop-pet.md §3–§5；说明见 desktop/README.md「桌宠窗口（pet.rs）」）。
//!
//! 输入
//!   - sidecar stdout 行 `[cpm-harness:pet] {"enabled":true,"pinMode":"always_on_top","startWithMainHidden":false,"allWorkspaces":true}`
//!     （main.rs 的 on_line 转进来；ready 行之前打一次，之后四个值任一变化再打）。缺键按 false / hidden / false / true
//!     （allWorkspaces 缺键 = 跟随所有桌面：老 sidecar 不带这个键，行为与加这个键之前一样）；
//!     **本代 sidecar 就绪时还没报过 pet 行 = 插件缺席**（老版本 sidecar 也是这样）→ 不建桌宠窗口；
//!   - 启动时 `${CPM_HARNESS_HOME:-~/.cpm-harness}/pet-state.json`（上次的 pet 行 + 窗口位置）：决定主窗口要不要先不显示
//!     （startWithMainHidden && enabled && pinMode!=hidden）、桌宠窗口放哪；
//!   - 桌宠页（label `pet` 的窗口，地址 `<base>/pet`）调的 9 个 `pet_*` 命令（capabilities/pet.json 只授予这个窗口）；
//!   - 桌宠原生右键菜单（菜单项 id 加 `pet:` 前缀，免得和菜单栏的 id 撞；交给页面时去掉前缀）。
//!
//! 输出
//!   - 桌宠窗口：透明、无边框、无阴影、不可改尺寸、不在任务栏、不抢焦点（macOS orderFrontRegardless），
//!     macOS 上建好后换成非激活面板（NSPanel 子类 CpmPetPanel + NonactivatingPanel + WindowServer 防激活标记：普通 App 的 NSWindow
//!     进不了别的 App 的全屏 Space，见 prepare_native / mod panel；点桌宠也不激活 App），
//!     allWorkspaces=true 时所有桌面（Space）+ 别的 App 的全屏 Space 里都可见（false = 只待在当前桌面，运行中改了也跟着重设），
//!     pinMode=always_on_top 时置顶（NSFloatingWindowLevel）；创建后立即整窗鼠标穿透；
//!   - 光标流：桌宠可见期间 ~20Hz 采样光标，光标或窗口位置变了就 eval `window.__cpmPet.onCursor(sx,sy,wx,wy)`（逻辑像素）；
//!     光标离开窗口矩形时壳打开穿透，在矩形内由页面按命中（alpha mask / data-interactive）调 pet_set_passthrough 决定；
//!   - 窗口移动 / 改尺寸 / 换倍率 → `window.__cpmPet.onLayout()`；菜单项 → `window.__cpmPet.onCommand('<id>')`
//!     （toggle-main / open-chat / open-settings / quit 由壳自己处理）；
//!   - pet-state.json：`{"v":1,"enabled":..,"pinMode":..,"startWithMainHidden":..,"allWorkspaces":..,"x":..,"y":..}`（逻辑像素，值变了才写）。
//!
//! 坐标：全部是「逻辑像素、主显示器左上角为原点」。macOS 上 tao 的 cursor_position 按**主显示器**倍率换成物理像素，
//! 窗口位置 / 尺寸按**窗口所在显示器**倍率，显示器几何按**各自**倍率——换算回逻辑像素时各除各的（见 sample / monitor_geom），
//! 混合倍率的多显示器上才不会错位。
//!
//! 线程：碰窗口的函数都在主线程跑——reconcile（投递到主线程）、光标采样（后台线程只负责按拍投递）、同步命令
//! （Tauri 2 的同步命令本来就在主线程执行）；pet 行在 stdout 读线程上只记状态、写盘。持锁期间不调 Tauri 的窗口 API。

use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::utils::config::BackgroundThrottlingPolicy;
use tauri::webview::{NewWindowResponse, PageLoadEvent, PageLoadPayload};
use tauri::{
    AppHandle, CloseRequestApi, LogicalPosition, LogicalSize, Manager, Monitor, State, Url, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent, Wry,
};

use crate::{Phase, ShellState, MAIN};

/// pet 行前缀（后接单行 JSON）。改这里必须同步 packages/admin-server/src/desktop.ts 的 PET_PREFIX 与 docs/desktop-pet.md §3。
pub const LINE_PREFIX: &str = "[cpm-harness:pet] ";
/// 桌宠窗口 label（capabilities/pet.json 的 windows 按它授权）。
pub const PET: &str = "pet";
/// 数据目录里记住上次 pet 行 + 窗口位置的文件。
pub const STATE_FILE: &str = "pet-state.json";
/// 菜单栏「窗口」子菜单新增的三项（id 不带 `pet:` 前缀：那个前缀留给桌宠右键菜单）。
pub const MENU_SHOW_PET: &str = "window-show-pet";
pub const MENU_HIDE_PET: &str = "window-hide-pet";
pub const MENU_HIDE_MAIN: &str = "window-hide-main";

/// 桌宠右键菜单项 id 的前缀（交给页面 onCommand 时去掉）。
const MENU_PREFIX: &str = "pet:";
/// 初始窗口尺寸（逻辑像素；契约 §4：基准 100 = 420×700）。之后由页面按角色 / 缩放算好用 pet_set_size 改。
const BASE_SIZE: (f64, f64) = (420.0, 700.0);
/// 默认位置：主显示器工作区右下角，各留这么多。
const EDGE_MARGIN: f64 = 24.0;
/// 记住的位置要算数：窗口（按初始尺寸）至少要有这么大一块落在某个显示器的工作区里。
const MIN_VISIBLE: (f64, f64) = (200.0, 160.0);
/// pet_set_size：高度不超过工作区高减这么多。
const WORK_AREA_SLACK: f64 = 8.0;
/// 光标流的节拍（~20Hz）：视线跟随 / 穿透判定用，20Hz 足够顺滑（原 33ms/30Hz 在 Windows 上
/// 每秒 30 次唤起主线程采样是空闲 CPU 的组成部分之一；再慢拖拽中的穿透判定会变钝，先保守降一档）。
const CURSOR_INTERVAL: Duration = Duration::from_millis(50);
/// 最近一次 pet_move_to 之后这么久之内算「拖动中」：壳不改穿透（拖快了光标会短暂跑到窗口外面）。
const DRAG_GRACE: Duration = Duration::from_millis(400);
/// 壳刚请求的位置 / 尺寸在这么久之内视为最新（窗口移动 / 改尺寸是异步生效的，紧跟着读窗口可能还是旧值）。
const PENDING_FRESH: Duration = Duration::from_millis(1000);
/// 等上一扇桌宠窗口真正销毁（destroy 是异步的）再重建，最多重试这么多次（每次 200ms）。
const MAX_RECREATE_RETRIES: u32 = 20;
/// 桌宠上屏后多久读回 WindowServer 的防激活标记（离屏实测上屏后立即读还没同步，0.6s 后已同步）。
#[cfg(target_os = "macos")]
const ACTIVATION_CHECK_DELAY: Duration = Duration::from_millis(1000);
/// 「大小」子菜单的档位（契约 §5：70 / 100 / 140 / 200；文案按菜单语言取，见 src/menu_i18n.rs）。
const SCALE_STEPS: [u32; 4] = [70, 100, 140, 200];
/// 窗口移动 / 改尺寸 / 换倍率、页面加载完成时 eval 的脚本（契约原文）。
pub const LAYOUT_JS: &str = "window.__cpmPet && window.__cpmPet.onLayout()";

// ─── 词表与 pet 行 ───────────────────────────────────────────────────

/// 契约 §2 的 `pet.pinMode`。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum PinMode {
    /// 始终置顶
    AlwaysOnTop,
    /// 普通层级（可被别的窗口盖住）
    Desktop,
    /// 暂时隐藏（窗口不销毁）
    Hidden,
}

impl PinMode {
    pub fn as_str(self) -> &'static str {
        match self {
            PinMode::AlwaysOnTop => "always_on_top",
            PinMode::Desktop => "desktop",
            PinMode::Hidden => "hidden",
        }
    }

    pub fn parse(s: &str) -> Option<PinMode> {
        match s {
            "always_on_top" => Some(PinMode::AlwaysOnTop),
            "desktop" => Some(PinMode::Desktop),
            "hidden" => Some(PinMode::Hidden),
            _ => None,
        }
    }
}

/// sidecar 报来的期望（一行 pet 行；pet-state.json 记的也是它）。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct PetDesired {
    pub enabled: bool,
    pub pin_mode: PinMode,
    pub start_with_main_hidden: bool,
    /// 跟随所有虚拟桌面（macOS Space）与全屏应用旁可见：桌宠窗口的 collectionBehavior 带不带 CanJoinAllSpaces
    pub all_workspaces: bool,
}

impl PetDesired {
    /// 应该看得见桌宠：开着且不是「暂时隐藏」。
    pub fn visible(self) -> bool {
        self.enabled && self.pin_mode != PinMode::Hidden
    }

    /// 启动时主窗口要不要先不显示（契约 §4：startWithMainHidden && enabled && pinMode!=hidden）。
    pub fn starts_main_hidden(self) -> bool {
        self.start_with_main_hidden && self.visible()
    }

    /// 日志 / 比对用：与 pet 行同键序的 JSON。
    pub fn json(self) -> String {
        format!(
            r#"{{"enabled":{},"pinMode":"{}","startWithMainHidden":{},"allWorkspaces":{}}}"#,
            self.enabled,
            self.pin_mode.as_str(),
            self.start_with_main_hidden,
            self.all_workspaces
        )
    }
}

/// 解析 pet 行的 JSON 部分。只认四个键：缺键（或 null）按 enabled=false、pinMode=hidden、startWithMainHidden=false、
/// allWorkspaces=true（老 sidecar 不带这个键 = 跟随所有桌面，与加这个键之前的行为一致）；
/// 键在但类型不对 / pinMode 不认识 → 报错（壳记日志、不动桌宠）；多余的键忽略（往后加字段不打坏老壳）。
pub fn parse_line(raw: &str) -> Result<PetDesired, String> {
    let v: Value = serde_json::from_str(raw).map_err(|e| format!("不是 JSON：{e}"))?;
    let obj = v.as_object().ok_or_else(|| "不是 JSON 对象".to_string())?;
    parse_fields(obj)
}

fn parse_fields(obj: &serde_json::Map<String, Value>) -> Result<PetDesired, String> {
    let flag = |key: &str| match obj.get(key) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(b)) => Ok(*b),
        Some(other) => Err(format!("{key} 不是布尔值：{other}")),
    };
    let pin_mode = match obj.get("pinMode") {
        None | Some(Value::Null) => PinMode::Hidden,
        Some(Value::String(s)) => PinMode::parse(s).ok_or_else(|| format!("不认识的 pinMode：{s}"))?,
        Some(other) => return Err(format!("pinMode 不是字符串：{other}")),
    };
    let all_workspaces = match obj.get("allWorkspaces") {
        None | Some(Value::Null) => true, // 缺键 = 默认开启（老 sidecar / 老 pet-state.json 不带这个键时行为不变）
        Some(Value::Bool(b)) => *b,
        Some(other) => return Err(format!("allWorkspaces 不是布尔值：{other}")),
    };
    Ok(PetDesired { enabled: flag("enabled")?, pin_mode, start_with_main_hidden: flag("startWithMainHidden")?, all_workspaces })
}

// ─── pet-state.json ──────────────────────────────────────────────────

/// pet-state.json 的内容：最近一次 pet 行 + 桌宠窗口左上角位置（逻辑像素；还没有就是 None，文件里写 null）。
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct PetFile {
    pub desired: PetDesired,
    pub pos: Option<(f64, f64)>,
}

/// `{"v":1,"enabled":true,"pinMode":"always_on_top","startWithMainHidden":false,"allWorkspaces":true,"x":1200,"y":400}`（键序固定，末尾换行）。
pub fn state_json(f: &PetFile) -> String {
    let (x, y) = match f.pos {
        Some((x, y)) if x.is_finite() && y.is_finite() => (js_num(x), js_num(y)),
        _ => ("null".to_string(), "null".to_string()),
    };
    format!(
        "{{\"v\":1,\"enabled\":{},\"pinMode\":\"{}\",\"startWithMainHidden\":{},\"allWorkspaces\":{},\"x\":{x},\"y\":{y}}}\n",
        f.desired.enabled,
        f.desired.pin_mode.as_str(),
        f.desired.start_with_main_hidden,
        f.desired.all_workspaces
    )
}

/// 读 pet-state.json：读不到、不是 JSON 对象、v 不是 1、四个键类型不对 → None（按「没有」处理；键缺了按 parse_fields 的默认，
/// 老文件没有 allWorkspaces = true）；x / y 不是两个有限数 → 只当没记住位置。
pub fn read_state(path: &Path) -> Option<PetFile> {
    let text = fs::read_to_string(path).ok()?;
    let v: Value = serde_json::from_str(&text).ok()?;
    let obj = v.as_object()?;
    if obj.get("v").and_then(Value::as_u64) != Some(1) {
        return None;
    }
    let desired = parse_fields(obj).ok()?;
    let pos = match (obj.get("x").and_then(Value::as_f64), obj.get("y").and_then(Value::as_f64)) {
        (Some(x), Some(y)) if x.is_finite() && y.is_finite() => Some((x, y)),
        _ => None,
    };
    Some(PetFile { desired, pos })
}

/// 原子写（先写临时文件再改名）。
pub fn write_state(path: &Path, f: &PetFile) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    fs::write(&tmp, state_json(f))?;
    fs::rename(&tmp, path)
}

// ─── 几何（纯函数，单测覆盖）──────────────────────────────────────────

/// 逻辑像素矩形（左上角 + 宽高）。
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Rect {
    pub fn right(&self) -> f64 {
        self.x + self.w
    }

    pub fn bottom(&self) -> f64 {
        self.y + self.h
    }

    pub fn center(&self) -> (f64, f64) {
        (self.x + self.w / 2.0, self.y + self.h / 2.0)
    }

    /// 点在矩形里（左上闭、右下开）。
    pub fn contains(&self, (px, py): (f64, f64)) -> bool {
        px >= self.x && px < self.right() && py >= self.y && py < self.bottom()
    }

    /// 与另一个矩形相交部分的宽、高（不相交为 0）。
    fn overlap(&self, o: &Rect) -> (f64, f64) {
        let w = (self.right().min(o.right()) - self.x.max(o.x)).max(0.0);
        let h = (self.bottom().min(o.bottom()) - self.y.max(o.y)).max(0.0);
        (w, h)
    }

    /// 点到矩形的距离（在里面为 0）。
    fn distance(&self, (px, py): (f64, f64)) -> f64 {
        let dx = (self.x - px).max(px - self.right()).max(0.0);
        let dy = (self.y - py).max(py - self.bottom()).max(0.0);
        (dx * dx + dy * dy).sqrt()
    }
}

/// 一个显示器的整屏范围与工作区（去掉菜单栏 / 程序坞），逻辑像素。
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct MonitorGeom {
    pub bounds: Rect,
    pub work: Rect,
}

/// 记住的位置还能不能用：按初始尺寸放上去，至少有 200×160 落在**某一个**显示器的工作区里。
pub fn position_usable(pos: (f64, f64), size: (f64, f64), works: &[Rect]) -> bool {
    let r = Rect { x: pos.0, y: pos.1, w: size.0, h: size.1 };
    works.iter().any(|wa| {
        let (w, h) = r.overlap(wa);
        w >= MIN_VISIBLE.0 && h >= MIN_VISIBLE.1
    })
}

/// 默认位置：工作区右下角各留 24px；工作区放不下时贴左 / 贴上。
pub fn default_position(work: Rect, size: (f64, f64)) -> (f64, f64) {
    let x = (work.right() - EDGE_MARGIN - size.0).max(work.x);
    let y = (work.bottom() - EDGE_MARGIN - size.1).max(work.y);
    (x, y)
}

/// 把起点 start（长度 len）钳进 [lo, hi]：放得下就整段落在区间里，放不下就贴 lo。
pub fn clamp_start(start: f64, len: f64, lo: f64, hi: f64) -> f64 {
    if len >= hi - lo {
        lo
    } else {
        start.clamp(lo, hi - len)
    }
}

/// pet_set_size 改尺寸时以哪里为锚。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Anchor {
    /// 底边与水平中心不动（契约 §4；页面定过一次尺寸之后都是它）
    BottomCenter,
    /// 左上角不动：窗口按 pet-state.json 记的位置建出来后，页面**第一次**定尺寸。记的是上次实际尺寸的左上角，
    /// 若这里也按底边 / 中心对齐，每次重启桌宠都会往左上漂 (新尺寸 − 420×700) 的一半 / 全部
    TopLeft,
    /// 按新尺寸重算默认右下角：窗口在默认位置建出来后，页面第一次定尺寸
    Corner,
}

/// 页面第一次定尺寸按建窗时的位置来源选锚，之后一律底边 + 水平中心。
pub fn anchor_for(sized: bool, restored: bool) -> Anchor {
    match (sized, restored) {
        (true, _) => Anchor::BottomCenter,
        (false, true) => Anchor::TopLeft,
        (false, false) => Anchor::Corner,
    }
}

/// pet_set_size 的几何：高度不超过工作区高 − 8，按锚定位，再钳回屏内——纵向进窗口所在显示器的工作区，
/// 横向不出全部显示器工作区的水平并集（span = (virtualMinX, virtualMaxRight)；拖到两块屏中间的桌宠不会被拽回一块屏）。
pub fn fit_window(cur: Rect, width: f64, height: f64, anchor: Anchor, work: Rect, span: (f64, f64)) -> Rect {
    let h = height.min(work.h - WORK_AREA_SLACK).max(1.0);
    let w = width.max(1.0);
    let (x, y) = match anchor {
        Anchor::BottomCenter => (cur.x + cur.w / 2.0 - w / 2.0, cur.bottom() - h),
        Anchor::TopLeft => (cur.x, cur.y),
        Anchor::Corner => default_position(work, (w, h)),
    };
    Rect { x: clamp_start(x, w, span.0, span.1), y: clamp_start(y, h, work.y, work.bottom()), w, h }
}

/// 点所在的显示器（按整屏范围）；不在任何一块屏上时取最近的一块；没有显示器时 None。
pub fn pick_monitor(p: (f64, f64), monitors: &[MonitorGeom]) -> Option<usize> {
    if let Some(i) = monitors.iter().position(|m| m.bounds.contains(p)) {
        return Some(i);
    }
    monitors
        .iter()
        .enumerate()
        .min_by(|a, b| a.1.bounds.distance(p).total_cmp(&b.1.bounds.distance(p)))
        .map(|(i, _)| i)
}

/// 全部显示器工作区的水平并集 (virtualMinX, virtualMaxRight)。
pub fn virtual_span(monitors: &[MonitorGeom]) -> Option<(f64, f64)> {
    let min = monitors.iter().map(|m| m.work.x).reduce(f64::min)?;
    let max = monitors.iter().map(|m| m.work.right()).reduce(f64::max)?;
    Some((min, max))
}

// ─── 菜单与页面脚本（纯函数，单测覆盖）──────────────────────────────

/// 「大小」子菜单里离当前缩放最近的一档（打勾用；等距取小的一档；非法值按 100）。
pub fn nearest_scale(scale: f64) -> u32 {
    if !scale.is_finite() {
        return 100;
    }
    SCALE_STEPS
        .iter()
        .copied()
        .min_by(|a, b| (f64::from(*a) - scale).abs().total_cmp(&(f64::from(*b) - scale).abs()))
        .unwrap_or(100)
}

/// 桌宠右键菜单项的原生 id：`pet:<契约 id>`。
pub fn menu_id(id: &str) -> String {
    format!("{MENU_PREFIX}{id}")
}

/// 菜单事件 id → 契约 id（不是桌宠菜单的项返回 None）。
pub fn strip_menu_id(id: &str) -> Option<&str> {
    id.strip_prefix(MENU_PREFIX).filter(|rest| !rest.is_empty())
}

/// pet_show_main 的 route → 主窗口要导航到的地址：`<base>/<route>`，且必须与本机服务同源
/// （页面给的是相对路由；绝对地址、javascript: 之类一律拒绝，主窗口绝不导航到别处）。
pub fn route_url(base: &Url, route: &str) -> Result<Url, String> {
    let rel = route.trim().trim_start_matches('/');
    let url = base.join(rel).map_err(|e| format!("拼不出地址：{e}"))?;
    if url.origin() != base.origin() {
        return Err(format!("不是本机服务的地址：{url}"));
    }
    Ok(url)
}

/// 页面脚本里的数字：保留两位小数、去掉多余的 0（-0 写成 0；非有限数写 0）。
pub fn js_num(v: f64) -> String {
    if !v.is_finite() {
        return "0".to_string();
    }
    let r = round2(v);
    format!("{}", if r == 0.0 { 0.0 } else { r })
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

/// 光标流：`window.__cpmPet && window.__cpmPet.onCursor(sx, sy, wx, wy)`（屏幕逻辑坐标 + 窗口左上逻辑坐标）。
pub fn cursor_js(sx: f64, sy: f64, wx: f64, wy: f64) -> String {
    format!(
        "window.__cpmPet && window.__cpmPet.onCursor({}, {}, {}, {})",
        js_num(sx),
        js_num(sy),
        js_num(wx),
        js_num(wy)
    )
}

/// 菜单项交给页面：`window.__cpmPet && window.__cpmPet.onCommand("<契约 id>")`（id 按 JSON 字符串转义）。
pub fn command_js(cmd: &str) -> String {
    format!(
        "window.__cpmPet && window.__cpmPet.onCommand({})",
        serde_json::to_string(cmd).unwrap_or_else(|_| "\"\"".to_string())
    )
}

/// 菜单栏「显示桌宠 / 隐藏桌宠」：在主窗口页面里写配置。现网 PUT /api/v1/config/:namespace 的请求体是 `{ values: {...} }`
/// （admin-server routes.ts；不是 values 包着的一律 400），配置文件锁住 pinMode 时也 400——都只在页面控制台告警。
pub fn config_put_js(pin: PinMode) -> String {
    format!(
        "fetch('/api/v1/config/pet',{{method:'PUT',headers:{{'content-type':'application/json'}},\
body:JSON.stringify({{values:{{pinMode:'{}'}}}})}})\
.then(function(r){{if(!r.ok)console.warn('[cpm-harness:pet] PUT /api/v1/config/pet 失败：HTTP '+r.status)}})\
.catch(function(e){{console.warn('[cpm-harness:pet] PUT /api/v1/config/pet 失败',e)}})",
        pin.as_str()
    )
}

// ─── reconcile 决策（纯函数，单测覆盖）──────────────────────────────

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Action {
    /// 什么都不动（本代 sidecar 还没报 pet 行：启动中先等）
    Keep,
    /// 没有就创建，有就显示；按 pinMode 设层级
    Show { on_top: bool },
    /// 隐藏（不销毁）
    Hide,
    /// 销毁窗口
    Destroy,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Plan {
    pub action: Action,
    /// 按期望桌宠本来就不该显示：主窗口必须可见（应用不能没有任何可见窗口）
    pub pet_off: bool,
    /// 日志用
    pub reason: &'static str,
}

/// 按「本代 sidecar 报的期望 + 是否就绪」决定桌宠窗口怎么办。
pub fn plan(desired: Option<PetDesired>, ready: bool) -> Plan {
    match desired {
        None if ready => Plan { action: Action::Destroy, pet_off: true, reason: "本代本机服务就绪了却没报 pet 行（桌宠插件缺席）" },
        None => Plan { action: Action::Keep, pet_off: false, reason: "本机服务还没报 pet 行" },
        Some(d) if !d.enabled => Plan { action: Action::Destroy, pet_off: true, reason: "pet.enabled=false" },
        Some(d) if d.pin_mode == PinMode::Hidden => Plan { action: Action::Hide, pet_off: true, reason: "pet.pinMode=hidden" },
        Some(d) if ready => Plan {
            action: Action::Show { on_top: d.pin_mode == PinMode::AlwaysOnTop },
            pet_off: false,
            reason: if d.pin_mode == PinMode::AlwaysOnTop { "pinMode=always_on_top" } else { "pinMode=desktop" },
        },
        Some(_) => Plan { action: Action::Hide, pet_off: false, reason: "本机服务不在就绪状态（启动中 / 已退出），桌宠页面用不了" },
    }
}

// ─── 状态 ────────────────────────────────────────────────────────────

/// 当前这扇桌宠窗口的运行时状态（窗口销毁 / 重建时整体重置）。
#[derive(Default)]
struct Win {
    /// 桌宠页现在加载的是哪一代本机服务、哪个地址：本机服务重启过（哪怕端口没变，页面里的连接也随旧进程断了）
    /// 或换了端口，就重新导航
    loaded: Option<(u64, Url)>,
    /// 当前层级是否置顶（None = 还没设过）
    on_top: Option<bool>,
    /// 当前 collectionBehavior 按哪个 allWorkspaces 设的（None = 还没设过）：与期望不同就重设
    all_workspaces: Option<bool>,
    /// 建窗时的位置来自 pet-state.json（页面第一次定尺寸时保持左上角）；false = 默认右下角
    restored: bool,
    /// 页面已经定过一次尺寸（之后改尺寸保持底边与水平中心）
    sized: bool,
    /// destroy() 已发出、窗口还没真没（这期间不能用同一个 label 新建）
    destroying: bool,
    /// 等旧窗口销毁后重建的重试次数
    retries: u32,
    /// 光标流在跑
    streaming: bool,
    /// 当前整窗穿透状态（壳最后一次设的值）
    ignoring: bool,
    /// 上次发给页面的 onCursor 参数（四舍五入到 0.01；相同不重发）
    last_cursor: Option<[f64; 4]>,
    /// 壳刚请求、可能还没生效的位置 / 尺寸（窗口移动 / 改尺寸是异步的）
    pending_move: Option<(f64, f64, Instant)>,
    pending_size: Option<(f64, f64, Instant)>,
    /// 拖动中（最近一次 pet_move_to 之后 DRAG_GRACE 内）：壳不改穿透
    drag_until: Option<Instant>,
}

impl Win {
    fn dragging(&self, now: Instant) -> bool {
        self.drag_until.is_some_and(|t| now < t)
    }
}

struct Inner {
    /// 最近一次 pet 行：(报它的 sidecar 代数, 期望)。只有「本代」报的才算数（见 plan）
    desired: Option<(u64, PetDesired)>,
    /// pet-state.json 里现在的内容（相同就不重复写）
    file: Option<PetFile>,
    /// 记住的窗口位置（逻辑像素；启动时 = 文件里的）
    pos: Option<(f64, f64)>,
    win: Win,
}

/// sidecar 报来新 pet 行后的结果。
pub struct DesiredChange {
    pub changed: bool,
    /// 这次写了 pet-state.json（与文件里的值不同）
    pub wrote: bool,
    pub persist: io::Result<()>,
}

pub struct Pet {
    state_file: PathBuf,
    /// 启动时读到的 pet-state.json
    boot: Option<PetFile>,
    inner: Mutex<Inner>,
    /// 光标流的代数：每次启动 / 停止 +1，旧线程看到代数变了就退出
    stream_gen: AtomicU64,
    /// 上一拍还没在主线程跑完就不再投递（主线程忙——比如右键菜单开着——时不堆积）
    tick_pending: AtomicBool,
}

impl Pet {
    pub fn new(home: &Path) -> Pet {
        let state_file = home.join(STATE_FILE);
        let boot = read_state(&state_file);
        Pet {
            state_file,
            boot,
            inner: Mutex::new(Inner { desired: None, file: boot, pos: boot.and_then(|f| f.pos), win: Win::default() }),
            stream_gen: AtomicU64::new(0),
            tick_pending: AtomicBool::new(false),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn state_file(&self) -> &Path {
        &self.state_file
    }

    /// 启动时读到的 pet-state.json（日志用）。
    pub fn boot(&self) -> Option<PetFile> {
        self.boot
    }

    /// 主窗口要不要先不显示（按启动时的 pet-state.json；sidecar 失败 / 超时时 main.rs 会把主窗口显示出来）。
    pub fn start_main_hidden(&self) -> bool {
        self.boot.is_some_and(|f| f.desired.starts_main_hidden())
    }

    /// 第 `gen` 代 sidecar 报的期望（没报过 = None）。
    fn desired_for(&self, gen: u64) -> Option<PetDesired> {
        self.lock().desired.filter(|(g, _)| *g == gen).map(|(_, d)| d)
    }

    /// sidecar 报来新 pet 行：记下（连同代数），与文件里不同就写 pet-state.json。任意线程可调。
    pub fn set_desired(&self, gen: u64, desired: PetDesired) -> DesiredChange {
        let changed = {
            let mut g = self.lock();
            let changed = g.desired.map(|(_, d)| d) != Some(desired);
            g.desired = Some((gen, desired));
            changed
        };
        match self.persist() {
            Ok(wrote) => DesiredChange { changed, wrote, persist: Ok(()) },
            Err(e) => DesiredChange { changed, wrote: false, persist: Err(e) },
        }
    }

    /// 把「最近的期望 + 记住的位置」写进 pet-state.json（与文件里相同就不写）；返回这次写没写。
    fn persist(&self) -> io::Result<bool> {
        let mut g = self.lock();
        let Some(desired) = g.desired.map(|(_, d)| d).or(g.file.map(|f| f.desired)) else {
            return Ok(false);
        };
        let next = PetFile { desired, pos: g.pos };
        if g.file == Some(next) {
            return Ok(false);
        }
        write_state(&self.state_file, &next)?;
        g.file = Some(next);
        Ok(true)
    }

    /// 停光标流（旧线程下一拍看到代数变了就退出）。
    pub fn stop_stream(&self) {
        self.stream_gen.fetch_add(1, Ordering::SeqCst);
        self.lock().win.streaming = false;
    }

    fn destroying(&self) -> bool {
        self.lock().win.destroying
    }
}

// ─── reconcile（主线程）─────────────────────────────────────────────

/// 主线程：按「本代 sidecar 报的期望 + 是否就绪」创建 / 显示 / 隐藏 / 销毁桌宠窗口。幂等，随时可调。
/// 任何让桌宠看不见的变化都先保证主窗口可见（主窗口被藏起来时把它显示出来）。
pub fn reconcile(shell: &ShellState, app: &AppHandle, why: &str) {
    if shell.quitting.load(Ordering::SeqCst) {
        return; // 退出途中不再动窗口
    }
    let (phase, gen, base) = {
        let g = crate::lock(&shell.inner);
        (g.phase, g.generation, g.base_url.clone())
    };
    if phase == Phase::Stopping {
        return;
    }
    let pet = &shell.pet;
    let window = app.get_webview_window(PET);
    if window.is_none() {
        pet.lock().win.destroying = false; // 上一扇已经真没了
    }
    let visible = !pet.destroying() && window.as_ref().is_some_and(|w| w.is_visible().unwrap_or(false));
    let base = base.filter(|_| phase == Phase::Ready);
    let p = plan(pet.desired_for(gen), base.is_some());
    match p.action {
        Action::Keep => {}
        Action::Show { on_top } => {
            if let Some(base) = base.as_ref() {
                show(shell, app, window, gen, base, on_top, why);
            }
        }
        Action::Hide => {
            if p.pet_off || visible {
                shell.show_main(app, &format!("桌宠不显示：{}", p.reason));
            }
            if let Some(w) = window.filter(|_| visible) {
                hide(shell, &w, &format!("{}；{why}", p.reason));
            }
        }
        Action::Destroy => {
            if p.pet_off || visible {
                shell.show_main(app, &format!("桌宠关闭：{}", p.reason));
            }
            if let Some(w) = window {
                destroy(shell, &w, &format!("{}；{why}", p.reason));
            }
        }
    }
}

fn show(shell: &ShellState, app: &AppHandle, window: Option<WebviewWindow<Wry>>, gen: u64, base: &Url, on_top: bool, why: &str) {
    let pet = &shell.pet;
    // 期望的「跟随所有桌面」（最近一次 pet 行；没报过按默认开启）。取锁读完立刻放：后面调窗口 API 时不持锁
    let all_workspaces = pet.lock().desired.map_or(true, |(_, d)| d.all_workspaces);
    let w = match window {
        Some(_) if pet.destroying() => return recreate_later(shell, app),
        Some(w) => w,
        None => match create(shell, app, gen, base, on_top, all_workspaces) {
            Ok(w) => w,
            Err(e) => {
                shell.note(&format!("桌宠：创建窗口失败（{e}）"));
                shell.show_main(app, "桌宠窗口没建起来");
                return;
            }
        },
    };
    let (reload, relevel, rejoin) = {
        let mut g = pet.lock();
        let reload = !matches!(&g.win.loaded, Some((g0, b)) if *g0 == gen && b == base);
        if reload {
            g.win.loaded = Some((gen, base.clone()));
            g.win.last_cursor = None;
        }
        let relevel = g.win.on_top != Some(on_top);
        if relevel {
            g.win.on_top = Some(on_top);
        }
        // 只改了 allWorkspaces（层级没变）时 relevel 不会触发，单独比对
        let rejoin = g.win.all_workspaces != Some(all_workspaces);
        if rejoin {
            g.win.all_workspaces = Some(all_workspaces);
        }
        (reload, relevel, rejoin)
    };
    if reload {
        match base.join("pet") {
            Ok(url) => {
                shell.note(&format!("桌宠：本机服务重启过 / 换了地址，桌宠页重新加载 → {url}"));
                let _ = w.navigate(url);
            }
            Err(e) => shell.note(&format!("桌宠：拼桌宠页地址失败：{base} + pet：{e}")),
        }
    }
    if relevel {
        let _ = w.set_always_on_top(on_top);
        shell.note(&format!("桌宠：层级 → {}", if on_top { "始终置顶" } else { "普通层级" }));
    }
    // 改过层级也紧跟着把 collectionBehavior 按期望整体重设一遍（见 reapply_collection_behavior）；只改了 allWorkspaces 时同样重设
    if relevel || rejoin {
        let ok = reapply_collection_behavior(&w, all_workspaces);
        if rejoin || !ok {
            shell.note(&format!(
                "桌宠：所在桌面 → {}{}",
                workspaces_label(all_workspaces),
                if ok { "" } else { "（拿不到原生窗口，没设成）" }
            ));
        }
    }
    if !w.is_visible().unwrap_or(false) {
        order_front(&w);
        // Linux：建窗时没设穿透（见 create），显示之后按当前状态补上（窗口已 realize；再次显示时重设一遍也无妨）
        #[cfg(target_os = "linux")]
        {
            let ignoring = pet.lock().win.ignoring;
            let _ = w.set_ignore_cursor_events(ignoring);
        }
        shell.note(&format!("桌宠：显示（{}；{why}）", if on_top { "始终置顶" } else { "普通层级" }));
        check_activation_tag_later(shell, app);
    }
    ensure_stream(shell, app);
}

fn hide(shell: &ShellState, w: &WebviewWindow<Wry>, why: &str) {
    shell.pet.stop_stream();
    let _ = w.hide();
    shell.note(&format!("桌宠：隐藏窗口（{why}）"));
}

fn destroy(shell: &ShellState, w: &WebviewWindow<Wry>, why: &str) {
    {
        let mut g = shell.pet.lock();
        if g.win.destroying {
            return;
        }
        g.win = Win { destroying: true, ..Win::default() };
    }
    shell.pet.stop_stream();
    // destroy 是异步的：先藏起来。用 destroy 不用 close——close 会先发 CloseRequested，而桌宠窗口的 CloseRequested 一律拦下只隐藏
    let _ = w.hide();
    match w.destroy() {
        Ok(()) => shell.note(&format!("桌宠：关闭窗口（{why}）")),
        Err(e) => shell.note(&format!("桌宠：关闭窗口失败（{e}；{why}）")),
    }
}

/// 上一扇桌宠窗口还在销毁中（同一个 label 不能重复建）：过一会儿再 reconcile。
fn recreate_later(shell: &ShellState, app: &AppHandle) {
    let n = {
        let mut g = shell.pet.lock();
        g.win.retries += 1;
        g.win.retries
    };
    if n > MAX_RECREATE_RETRIES {
        shell.note("桌宠：上一扇桌宠窗口迟迟没有销毁，不再重建（重启 App 可恢复）");
        return;
    }
    let s = shell.clone();
    let h = app.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(200));
        s.reconcile_pet_later(&h, "等上一扇桌宠窗口销毁后重建");
    });
}

fn create(
    shell: &ShellState,
    app: &AppHandle,
    gen: u64,
    base: &Url,
    on_top: bool,
    all_workspaces: bool,
) -> Result<WebviewWindow<Wry>, String> {
    let url = base.join("pet").map_err(|e| format!("拼桌宠页地址失败：{base} + pet：{e}"))?;
    // Linux：透明窗口要合成器。没有时不建桌宠（不透明的桌宠是一整块底色挡在桌面上）：调用方记「创建窗口失败」、
    // 保证主窗口可见，等同桌宠插件缺席，不影响启动
    #[cfg(target_os = "linux")]
    if let Some(why) = linux_transparency_missing() {
        return Err(format!("本机桌面不支持透明窗口（{why}），不显示桌宠"));
    }
    let geoms = monitors(app);
    let works: Vec<Rect> = geoms.iter().map(|m| m.work).collect();
    let saved = shell.pet.lock().pos;
    let ((x, y), restored, where_from) = match saved {
        Some(p) if position_usable(p, BASE_SIZE, &works) => (p, true, "上次的位置".to_string()),
        other => {
            let corner = default_position(primary_work(app, &geoms), BASE_SIZE);
            let note = match other {
                Some((sx, sy)) => format!(
                    "默认右下角（上次的位置 {},{} 不在任何显示器的工作区里——至少要 {}×{} 落在里面）",
                    js_num(sx),
                    js_num(sy),
                    MIN_VISIBLE.0,
                    MIN_VISIBLE.1
                ),
                None => "默认右下角".to_string(),
            };
            (corner, false, note)
        }
    };
    let on_load = shell.clone();
    let on_new = shell.clone();
    let builder = WebviewWindowBuilder::new(app, PET, WebviewUrl::External(url.clone()))
        .title("CPM-o Desktop 桌宠")
        .decorations(false)
        .shadow(false)
        .resizable(false)
        // 不能最小化 / 关闭：⌘M / ⌘W 落到聚焦的桌宠上时只会响一声（桌宠只能经配置隐藏 / 关闭）
        .minimizable(false)
        .maximizable(false)
        .closable(false)
        .always_on_top(on_top)
        // 跟随所有桌面（Space）：tao 建窗时按它加 / 摘 CanJoinAllSpaces；macOS 上 prepare_native 随后再按同一个值设一遍
        .visible_on_all_workspaces(all_workspaces)
        .skip_taskbar(true)
        .focused(false)
        .accept_first_mouse(true)
        .visible(false)
        .inner_size(BASE_SIZE.0, BASE_SIZE.1)
        .position(x, y)
        // 页面里跑着语音会话（WS + 播放 / 采集音频）：被别的窗口盖住（普通层级）/ 暂时隐藏时也不让 WebKit 节流或挂起它
        .background_throttling(BackgroundThrottlingPolicy::Disabled)
        // window.open / target=_blank：交给系统默认浏览器（与主窗口一致）
        .on_new_window(move |url, _features| {
            if matches!(url.scheme(), "http" | "https" | "mailto") {
                on_new.note(&format!("桌宠页新窗口请求 → 系统浏览器：{url}"));
                on_new.open_external(vec![OsString::from(url.as_str())]);
            }
            NewWindowResponse::Deny
        })
        .on_page_load(move |w, payload| on_page_load(&on_load, &w, &payload));
    // macOS 不开 macos-private-api，builder 没有 transparent()：透明化在建好后由 prepare_native 运行时做；
    // Windows（WebView2 背景 alpha 0）/ Linux（RGBA visual，前面已确认有合成器）在建窗时就透明
    #[cfg(not(target_os = "macos"))]
    let builder = builder.transparent(true);
    let w = builder.build().map_err(|e| e.to_string())?;
    {
        let mut g = shell.pet.lock();
        g.win = Win {
            loaded: Some((gen, base.clone())),
            on_top: Some(on_top),
            all_workspaces: Some(all_workspaces),
            restored,
            ignoring: true,
            ..Win::default()
        };
    }
    // 透明区域不挡点击：先整窗穿透，光标进来后由页面按命中决定。
    // Linux 除外：tao 0.35 在窗口还没 realize（visible(false) 建出来、从没显示过）时设穿透会 unwrap 空的 GdkWindow，
    // 整个进程 panic → abort（实测）；改到第一次显示之后再设（show() 里 order_front 后面，同一个请求队列，先显示再设）
    #[cfg(not(target_os = "linux"))]
    let _ = w.set_ignore_cursor_events(true);
    #[cfg(target_os = "macos")]
    match prepare_native(&w, all_workspaces) {
        None => shell.note("桌宠：拿不到 NSWindow / WKWebView，窗口透明化没做成（可能显示成白底），也没换成非激活面板"),
        Some(Ok(how)) => shell.note(&format!("桌宠窗口：已换成非激活面板（可进全屏 Space；{how}）")),
        Some(Err(why)) => shell.note(&format!("桌宠窗口：没换成非激活面板，仍是普通窗口（进不了别的 App 的全屏 Space）：{why}")),
    }
    install_window_events(shell, app, &w);
    shell.note(&format!(
        "桌宠：创建窗口 {url}（{}×{}，位置 {},{} = {where_from}；{}；{}）",
        BASE_SIZE.0,
        BASE_SIZE.1,
        js_num(x),
        js_num(y),
        if on_top { "始终置顶" } else { "普通层级" },
        workspaces_label(all_workspaces)
    ));
    Ok(w)
}

/// Linux（主线程）：透明窗口的前提——默认屏幕有 RGBA visual 且有合成器（Wayland 总有；X11 要窗口管理器开着
/// compositing，Xvfb / 不带合成的轻量窗口管理器没有）。返回缺的是什么；None = 能透明。
#[cfg(target_os = "linux")]
fn linux_transparency_missing() -> Option<&'static str> {
    match gtk::gdk::Screen::default() {
        None => Some("拿不到默认屏幕"),
        Some(s) if s.rgba_visual().is_none() => Some("显示服务器没有 RGBA visual"),
        Some(s) if !s.is_composited() => Some("没有合成器：X11 窗口管理器没开 compositing"),
        Some(_) => None,
    }
}

/// macOS（主线程，建窗 visible(false) 之后、首次 order_front 之前调一次）：
/// 1. 先把窗口换成非激活面板（into_nonactivating_panel：TaoWindow → CpmPetPanel + NonactivatingPanel 位）——普通 App 的 NSWindow
///    进不了别的 App 的全屏 Space（macOS 10.14 起），非激活 NSPanel 才进得去；换不成就保持普通窗口（只是全屏 Space 里看不到），不影响下面几步；
/// 2. 窗口透明（NSWindow 非不透明 + 透明背景、WKWebView 不画白底 + 回弹区透明，与 appearance.rs 的 make_transparent 同一套，
///    但不碰窗口外观 / 标题栏）、无阴影、collectionBehavior（all_workspaces 时所有桌面 + 全屏应用旁可见、⌘` 轮换窗口时跳过，
///    见 pet_collection_behavior；**必须在换类之后设**，探针实测换类后再设才进得了全屏 Space）、不进「窗口」菜单的窗口列表、立即穿透。
///
/// 返回 None = 拿不到 NSWindow / WKWebView（什么都没做）；Some(换类结果)：Ok(类名变化) / Err(没换成的原因)，由调用方记壳日志。
#[cfg(target_os = "macos")]
fn prepare_native(w: &WebviewWindow<Wry>, all_workspaces: bool) -> Option<Result<String, String>> {
    use objc2_app_kit::NSColor;
    crate::appearance::platform::with_views(w, move |win, wk, _, _| {
        let panel = panel::into_nonactivating_panel(win, wk);
        win.setOpaque(false);
        win.setBackgroundColor(Some(&NSColor::clearColor()));
        win.setHasShadow(false);
        win.setCollectionBehavior(pet_collection_behavior(win.collectionBehavior(), all_workspaces));
        win.setExcludedFromWindowsMenu(true);
        // tao 的 set_ignore_cursor_events 是异步派发的；这里同步再设一次，显示出来的第一帧就是穿透的
        win.setIgnoresMouseEvents(true);
        crate::appearance::platform::set_draws_background(wk, false);
        // SAFETY: 公开 API（macOS 12+），主线程
        unsafe { wk.setUnderPageBackgroundColor(Some(&NSColor::clearColor())) };
        panel
    })
}

// ─── 桌宠窗口换成非激活面板（进别的 App 的全屏 Space）──────────────────
//
// 现象：allWorkspaces=true、collectionBehavior 已是 CanJoinAllSpaces|IgnoresCycle|FullScreenAuxiliary，切到别的 App 的全屏 Space
// 桌宠仍然不见。CGSCopySpacesForWindows 探针实测（1×1、alpha 0、穿透的不上屏窗口）：regular 激活策略下普通 NSWindow 只在 Space (1)，
// 进不了全屏 Space（macOS 10.14 起的限制）；非激活 NSPanel（styleMask 带 NonactivatingPanel）→ (1, 全屏 Space)，进得去；只给 NSWindow
// 加这一位、不换类 → 仍只在 (1)；accessory 激活策略也行，但会丢 Dock 图标和菜单栏，不采用。tao 建的窗口是 TaoWindow（NSWindow 子类）、建窗参数里没有面板选项，
// 所以建好（还没上屏）后用 object_setClass 换成本模块注册的 CpmPetPanel（NSPanel 子类）——探针按同样步骤（仿 TaoWindow → 换类 → 加位 →
// hidesOnDeactivate=NO → 设 collectionBehavior → orderFrontRegardless）实测进得了全屏 Space、canBecomeKey 照旧，运行中摘 / 加
// CanJoinAllSpaces 也跟着生效。
//
// 换类的安全前提（panel_swap_check 逐条核，任一不满足就不换、记一行壳日志，窗口照旧是普通窗口）：
// - 当前类是 tao 的 TaoWindow（或 KVO 给它生成的 NSKVONotifying_TaoWindow），是 NSWindow 不是 NSPanel；
// - TaoWindow 只有一个实例变量 focusable、只覆写了 canBecomeMainWindow / canBecomeKeyWindow / sendEvent:——CpmPetPanel 全部接住
//   （tao 升级改了这些就不换，免得悄悄丢行为）；反过来 NSPanel 自己多实现的方法里会直接碰到用户的是 cancel:（Esc 关面板），
//   CpmPetPanel 覆写成空；
// - 实例大小够（当前类 ≥ CpmPetPanel）、focusable 偏移相同（NSWindow / NSPanel 都是 520 字节，focusable 都在 513）：tao 之后按名字
//   get_ivar("focusable") 读写的是同一个字节，值原样保留；
// - KVO：观察是按对象当时的类登记的，换类之后再按新类撤观察就对不上号，抛 ObjC 异常、整个 App abort（离屏实测两个崩点都复现过）。
//   窗口身上有两拨观察：
//   · WebKit 在 WKWebView 进窗口时观察 contentLayoutRect / titlebarAppearsTransparent（isa 因此是 NSKVONotifying_TaoWindow）——
//     先把 WKWebView 从视图树上摘下（WebKit 按旧类撤掉这两条）→ 换类 → 原位装回（WebKit 按新类重新观察，KVO 生成
//     NSKVONotifying_CpmPetPanel，仍是面板；之后 wry 销毁时按新类撤，类一致，实测不崩）；
//   · AppKit 的自观察：macOS 26 上每扇 NSWindow 一建好就有一条 `_windowLayerContext`（观察者是 NSKVOForwarder，转发给窗口自己；
//     裸 TaoWindow、isa 没被换过也有），摘 WKWebView 撤不掉，只在窗口 dealloc 时撤——按新类撤必崩。所以：摘下 WKWebView 后剩下的
//     观察必须**只有** `_windowLayerContext`（observationInfo 没有公开 API 列观察项，按它的 description 判，纯函数
//     only_window_layer_self_observance；解析不了 / 有别的 key path 就不换类），并且**换类成功后给窗口多 retain 一次、永不释放**：
//     窗口永远不 dealloc，这条自观察就永远不用按新类撤，关桌宠重建、App 退出都不崩（离屏实测 3 轮建 / 销毁 + 进程正常退出）。
//     代价：每建一次桌宠泄漏一扇已关闭的空 NSWindow（tao 在 windowWillClose 里已 setDelegate:nil，没有悬空 delegate；TaoView 的状态
//     只在 view dealloc 时释放，所以是泄漏不是悬空；wry 本来也故意泄漏 WKWebView 的一次 retain）。桌宠一个进程通常只建一次，可接受。
//   窗口此时还没上屏，摘下 / 装回用户看不见。
// - 换类加位之后还要补打 WindowServer 的防激活标记（prevent_activation）：NSPanel 只在 init 里打，不补的话 AppKit 与 WindowServer
//   对「点了激活不激活 App」各说各的，别的桌面 / 全屏 Space 里看得见桌宠却点不了。
#[cfg(target_os = "macos")]
mod panel {
    use std::ffi::{c_void, CStr};
    use std::ptr;
    use std::sync::OnceLock;

    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Bool, ClassBuilder, Ivar, Sel};
    use objc2::{msg_send, sel, Message};
    use objc2_app_kit::{NSEvent, NSEventType, NSView, NSWindow, NSWindowStyleMask};
    use objc2_foundation::NSString;
    use objc2_web_kit::WKWebView;

    use super::{only_window_layer_self_observance, panel_swap_check, PanelSwapFacts, KVO_CLASS_PREFIX};

    /// 运行时注册的面板类名。
    const PANEL_CLASS: &CStr = c"CpmPetPanel";
    /// 与 tao 的 TaoWindow 同名同类型（Bool）的实例变量。
    const FOCUSABLE: &CStr = c"focusable";
    /// WindowServer 窗口标记里的「防激活」位（CGSInternal 的 kCGSPreventsActivationTagBit）：点这扇窗口不激活它的 App。
    const PREVENTS_ACTIVATION_TAG: u64 = 1 << 16;

    struct PanelClass {
        cls: &'static AnyClass,
        /// NSPanel：sendEvent: 固定往它身上找父类实现
        superclass: &'static AnyClass,
        /// CpmPetPanel 自己声明的 focusable
        focusable: &'static Ivar,
    }

    /// 注册一次 CpmPetPanel（进程内只注册一次；注册失败 = None，此后都不换类）。
    fn panel_class() -> Option<&'static PanelClass> {
        static CLASS: OnceLock<Option<PanelClass>> = OnceLock::new();
        CLASS.get_or_init(register).as_ref()
    }

    /// CpmPetPanel：superclass NSPanel；ivar focusable: Bool（与 TaoWindow 同名同类型，偏移才一致）；
    /// canBecomeKeyWindow 读 focusable（与 tao 同语义：桌宠页有文本框要能输入）、canBecomeMainWindow 恒 NO（面板不当主窗口）、
    /// sendEvent: 复刻 TaoWindow 的拖窗逻辑后交给 NSPanel 的实现、cancel: 什么都不做（见 cancel）。
    fn register() -> Option<PanelClass> {
        let superclass = AnyClass::get(c"NSPanel")?;
        let mut b = ClassBuilder::new(PANEL_CLASS, superclass)?;
        b.add_ivar::<Bool>(FOCUSABLE);
        // SAFETY: 三个实现的签名与 NSWindow 对应方法一致（BOOL (id, SEL) / void (id, SEL, NSEvent*)）
        unsafe {
            b.add_method(sel!(canBecomeKeyWindow), can_become_key as extern "C" fn(_, _) -> _);
            b.add_method(sel!(canBecomeMainWindow), can_become_main as extern "C" fn(_, _) -> _);
            b.add_method(sel!(sendEvent:), send_event as extern "C" fn(_, _, _));
            b.add_method(sel!(cancel:), cancel as extern "C" fn(_, _, _));
        }
        let cls = b.register();
        let focusable = cls.instance_variable(FOCUSABLE)?;
        Some(PanelClass { cls, superclass, focusable })
    }

    extern "C" fn can_become_key(this: &AnyObject, _: Sel) -> Bool {
        match panel_class() {
            // SAFETY: 只有 CpmPetPanel（或 KVO 在它上面生成的子类）的实例会走到这个实现；focusable 是 CpmPetPanel 自己声明的 Bool
            Some(p) => unsafe { *p.focusable.load::<Bool>(this) },
            None => Bool::YES,
        }
    }

    extern "C" fn can_become_main(_: &AnyObject, _: Sel) -> Bool {
        Bool::NO
    }

    extern "C" fn send_event(this: &AnyObject, _: Sel, event: &NSEvent) {
        // 同 tao 的 TaoWindow：WKWebView 盖满窗口时 movableByWindowBackground 不起作用，左键按下时自己发起拖窗
        if event.r#type() == NSEventType::LeftMouseDown {
            // SAFETY: NSWindow 的公开方法，签名对得上
            let movable: bool = unsafe { msg_send![this, isMovableByWindowBackground] };
            if movable {
                let _: () = unsafe { msg_send![this, performWindowDragWithEvent: event] };
            }
        }
        if let Some(p) = panel_class() {
            // 固定从 NSPanel 往上找实现：不能按「对象当前类的父类」——KVO 子类压在上面时父类是 CpmPetPanel 自己，会无限递归
            // SAFETY: this 是 NSPanel 子类的实例
            let _: () = unsafe { msg_send![super(this, p.superclass), sendEvent: event] };
        }
    }

    /// NSPanel 比 NSWindow 多实现了 cancel:（Esc 没被页面吃掉、沿响应链落到窗口时把面板关掉），TaoWindow 没有这个行为：
    /// 覆写成什么都不做，桌宠页里按 Esc 不会把桌宠窗口关掉 / 藏掉（与换类前一样）。
    extern "C" fn cancel(_: &AnyObject, _: Sel, _sender: Option<&AnyObject>) {}

    fn class_name(cls: &AnyClass) -> String {
        cls.name().to_string_lossy().into_owned()
    }

    /// cls 是不是 target 或它的子类（只走运行时的父类链，不发消息）。
    fn inherits(cls: &AnyClass, target: &AnyClass) -> bool {
        let mut c = Some(cls);
        while let Some(k) = c {
            if ptr::eq(k, target) {
                return true;
            }
            c = k.superclass();
        }
        false
    }

    /// 读换类判定要的事实（panel_swap_check 判）。
    fn facts(obj: &AnyObject, panel: &PanelClass) -> PanelSwapFacts {
        let cls = obj.class();
        let class = class_name(cls);
        let base = if class.starts_with(KVO_CLASS_PREFIX) { cls.superclass().unwrap_or(cls) } else { cls };
        PanelSwapFacts {
            class,
            base: class_name(base),
            base_methods: base.instance_methods().iter().map(|m| m.name().name().to_string_lossy().into_owned()).collect(),
            base_ivars: base.instance_variables().iter().map(|i| i.name().to_string_lossy().into_owned()).collect(),
            is_window: AnyClass::get(c"NSWindow").is_some_and(|w| inherits(cls, w)),
            is_panel: inherits(cls, panel.superclass),
            size: cls.instance_size(),
            panel_size: panel.cls.instance_size(),
            offset: cls.instance_variable(FOCUSABLE).map(Ivar::offset),
            panel_offset: Some(panel.focusable.offset()),
        }
    }

    /// 窗口此刻有没有被 KVO 观察（NSObject 公开的 observationInfo：没有观察者时为 NULL）。
    fn observed(obj: &AnyObject) -> bool {
        // SAFETY: NSObject(NSKeyValueObservingCustomization) 的公开属性，返回 void*
        let info: *mut c_void = unsafe { msg_send![obj, observationInfo] };
        !info.is_null()
    }

    /// observationInfo 的 description（列出每条观察的 key path；没有观察者 = None）。
    fn observation_description(obj: &AnyObject) -> Option<String> {
        // SAFETY: 同上；非 NULL 时它是 Foundation 的 NSKeyValueObservationInfo（NSObject 子类），主线程上同步读一次 description
        let info: *mut c_void = unsafe { msg_send![obj, observationInfo] };
        if info.is_null() {
            return None;
        }
        let info = info.cast::<AnyObject>();
        let desc: Retained<NSString> = unsafe { msg_send![info, description] };
        Some(desc.to_string())
    }

    /// 暂时从视图树上摘下的 WKWebView（原位装回要的信息）。
    struct Detached {
        view: Retained<WKWebView>,
        parent: Retained<NSView>,
        /// 原来压在它上面的那个兄弟视图（None = 它本来就在最上面）
        above: Option<Retained<NSView>>,
        /// 摘之前第一响应者是不是它（或它里面的视图）：wry 建窗时让它当了第一响应者
        focused: bool,
    }

    fn detach(win: &NSWindow, wk: &WKWebView) -> Result<Detached, String> {
        let view: &NSView = wk;
        // SAFETY: 主线程读视图树
        let parent = unsafe { view.superview() }.ok_or_else(|| "WKWebView 不在视图树上".to_string())?;
        let above = parent.subviews().iter().skip_while(|v| !ptr::eq(&**v, view)).nth(1);
        let focused = win
            .firstResponder()
            .and_then(|r| r.downcast::<NSView>().ok())
            .is_some_and(|r| r.isDescendantOf(view));
        let kept = wk.retain(); // 摘下时父视图会 release 它：自己先持一份，装回前不能没了
        view.removeFromSuperview();
        Ok(Detached { view: kept, parent, above, focused })
    }

    fn reattach(win: &NSWindow, d: Detached) {
        match &d.above {
            // NSWindowBelow = -1（NSWindowOrderingMode；objc2-app-kit 的 NSGraphics feature 没开，直接发消息）
            // SAFETY: NSView 的公开方法，参数类型对得上
            Some(a) => unsafe {
                let _: () = msg_send![&*d.parent, addSubview: &**d.view, positioned: -1isize, relativeTo: &**a];
            },
            None => d.parent.addSubview(&d.view),
        }
        if d.focused {
            win.makeFirstResponder(Some(&d.view));
        }
    }

    /// 换类本身（WKWebView 已摘下）：剩下的 KVO 观察只能是 AppKit 的 `_windowLayerContext` 自观察；KVO 撤观察时可能把 isa 还原成
    /// TaoWindow，按此刻的类重新核一遍再换；换成了就给窗口多 retain 一次、永不释放（见模块上方 KVO 一条）。
    fn swap(obj: &AnyObject, panel: &PanelClass) -> Result<(), String> {
        if let Some(desc) = observation_description(obj) {
            only_window_layer_self_observance(&desc)
                .map_err(|e| format!("摘下 WKWebView 后窗口还有换类后撤不了的 KVO 观察（{e}）"))?;
        }
        panel_swap_check(&facts(obj, panel))?;
        // SAFETY: panel_swap_check 已核实：当前类是 TaoWindow（或它的 KVO 子类，不加实例变量），实例大小 ≥ CpmPetPanel，
        // 唯一的实例变量 focusable 偏移相同、类型相同；TaoWindow 覆写的三个方法 CpmPetPanel 都有同语义实现；NSPanel 不比 NSWindow
        // 多实例变量（实例大小相同）。剩下的唯一观察（_windowLayerContext 自观察）只在 dealloc 时撤，下面永不释放保证它不会被撤。
        // 主线程、窗口还没上屏，没有并发改 isa 的人。
        let _previous = unsafe { AnyObject::set_class(obj, panel.cls) };
        // 永不释放：窗口不 dealloc，AppKit 就永远不按新类撤 _windowLayerContext 自观察（按新类撤 = ObjC 异常 abort）
        std::mem::forget(obj.retain());
        Ok(())
    }

    /// 把 tao 建的桌宠窗口换成非激活面板（见模块上方说明）。Ok = 换前 → 换后（装回 WKWebView 之后）的类名；Err = 没换的原因，窗口原样。
    pub fn into_nonactivating_panel(win: &NSWindow, wk: &WKWebView) -> Result<String, String> {
        let panel = panel_class().ok_or_else(|| "注册 CpmPetPanel 类失败（同名类已存在？）".to_string())?;
        let obj: &AnyObject = win.as_ref();
        let from = class_name(obj.class());
        // 先核一遍，不满足就连 WKWebView 都不动
        panel_swap_check(&facts(obj, panel))?;
        let detached = if observed(obj) { Some(detach(win, wk)?) } else { None };
        let remounted = detached.is_some();
        let swapped = swap(obj, panel);
        if let Some(d) = detached {
            reattach(win, d);
        }
        swapped?;
        // 换成 NSPanel 之后这一位才生效（NSWindow 不认它）：点桌宠不激活 App（等价 Electron 的 type: 'panel'）
        win.setStyleMask(win.styleMask() | NSWindowStyleMask::NonactivatingPanel);
        let activation = prevent_activation(win);
        // NSPanel 默认 YES（NSWindow 默认 NO）：不关的话用户一点别的 App 桌宠就消失
        win.setHidesOnDeactivate(false);
        // 保持 NSPanel 默认 NO：点桌宠任意处都能成为 key（与换类前一样）。设 YES 则只有点到 needsPanelToBecomeKey 的视图才成为 key，
        // 而 WKWebView 里的文本框是 DOM 元素、不是 NSTextField——桌宠页的输入框可能就打不了字
        // SAFETY: NSPanel 的公开属性（此刻已是 NSPanel 子类）
        let _: () = unsafe { msg_send![win, setBecomesKeyOnlyIfNeeded: false] };
        // 不调 setFloatingPanel：层级仍由 pinMode（set_always_on_top）管
        let to = class_name(obj.class());
        Ok(format!(
            "类 {from} → {to}{}；{}；已泄漏一次 retain 防 dealloc 崩溃",
            if remounted { "；WKWebView 摘下重挂过一次，KVO 观察已按新类重新登记" } else { "" },
            activation.unwrap_or_else(|e| format!("⚠ {e}：别的桌面 / 全屏 Space 里点桌宠可能没反应"))
        ))
    }

    /// 补打 WindowServer 的「防激活」窗口标记（PREVENTS_ACTIVATION_TAG）。
    ///
    /// setStyleMask: 只改 AppKit 这一侧（_isNonactivatingPanel 变 YES，点击时 AppKit 只偷 key 焦点、不激活 App）；这个标记 NSPanel 只在
    /// init 里按样式打一次（_panelInitCommonCode → 私有 -_setPreventsActivation:），之后改 styleMask 不会补（FB16484811）。桌宠是建好之后
    /// 换类再加位，init 早就过了：不补的话两边对不上——AppKit 当它是非激活面板，WindowServer 却按普通窗口「点了就激活 App」，
    /// 实测（0.2.26）切到别的桌面 / 全屏 Space 看得见桌宠、点不了也操作不了。离屏探针（上屏后读标记）：init 即非激活的 NSPanel 0x92201，
    /// NSWindow 换类 + 加位 0x82201（缺这一位），再补调 0x92201，与原生面板一致。标记要等窗口上屏、过一拍才同步到 WindowServer，
    /// 这里读不到，由 check_activation_tag_later 在显示后读回核对。
    fn prevent_activation(win: &NSWindow) -> Result<String, String> {
        let obj: &AnyObject = win.as_ref();
        // SAFETY: NSObject 的公开方法；-_setPreventsActivation: 是 NSWindow 的私有方法（BOOL 参数），先问过响应再发
        let responds: bool = unsafe { msg_send![obj, respondsToSelector: sel!(_setPreventsActivation:)] };
        if !responds {
            return Err("系统没有 -_setPreventsActivation:，WindowServer 防激活标记没打上".to_string());
        }
        let _: () = unsafe { msg_send![obj, _setPreventsActivation: true] };
        Ok("已补打 WindowServer 防激活标记".to_string())
    }

    /// 非激活面板在 WindowServer 上有没有「防激活」标记：Some(Ok(标记)) = 有，Some(Err(标记)) = 没有；
    /// 不是非激活面板（没换成类）/ 读不到标记 = None。只用来核对、记日志。
    pub fn activation_tag(win: &NSWindow) -> Option<Result<u64, u64>> {
        if !win.styleMask().contains(NSWindowStyleMask::NonactivatingPanel) {
            return None;
        }
        let tags = window_tags(win.windowNumber())?;
        Some(if tags & PREVENTS_ACTIVATION_TAG != 0 { Ok(tags) } else { Err(tags) })
    }

    /// WindowServer 的窗口标记（私有 CGSGetWindowTags，运行时按名字找，找不到 / 出错 = None）。
    fn window_tags(number: isize) -> Option<u64> {
        type MainConnection = unsafe extern "C" fn() -> i32;
        type GetTags = unsafe extern "C" fn(i32, u32, *mut u64, i32) -> i32;
        let wid = u32::try_from(number).ok().filter(|n| *n > 0)?;
        // SAFETY: dlsym 只查进程里已加载（AppKit 依赖）的 CoreGraphics 导出符号；两个函数的签名与 CGSInternal 的逆向声明一致：
        // 第 4 个参数是标记位数，64 位只写 tags[0]，缓冲区留了 128 位
        unsafe {
            let main = libc::dlsym(libc::RTLD_DEFAULT, c"CGSMainConnectionID".as_ptr());
            let get = libc::dlsym(libc::RTLD_DEFAULT, c"CGSGetWindowTags".as_ptr());
            if main.is_null() || get.is_null() {
                return None;
            }
            let main = std::mem::transmute::<*mut c_void, MainConnection>(main);
            let get = std::mem::transmute::<*mut c_void, GetTags>(get);
            let mut tags = [0u64; 2];
            (get(main(), wid, tags.as_mut_ptr(), 64) == 0).then_some(tags[0])
        }
    }

    /// 只碰 ObjC 运行时（注册类、读布局），不建窗口、不上屏。
    #[cfg(test)]
    mod tests {
        use objc2::ClassType;

        use super::*;
        use crate::pet::PANEL_REPLICATED_METHODS;

        #[test]
        fn panel_class_layout_matches_tao_window() {
            let window = NSWindow::class(); // 顺带保证 AppKit 已加载
            let p = panel_class().expect("CpmPetPanel 注册成功");
            assert_eq!(p.cls.name(), PANEL_CLASS);
            assert!(ptr::eq(p.cls.superclass().expect("有父类"), p.superclass));
            assert_eq!(p.superclass.name(), c"NSPanel");
            assert!(inherits(p.cls, window));
            // 仿 tao 0.35.3 的 TaoWindow：NSWindow 子类 + Bool ivar focusable
            let mut b = ClassBuilder::new(c"CpmPetTestTaoWindow", window).expect("测试类名不冲突");
            b.add_ivar::<Bool>(FOCUSABLE);
            let tao = b.register();
            assert!(tao.instance_size() >= p.cls.instance_size(), "{} < {}", tao.instance_size(), p.cls.instance_size());
            assert_eq!(tao.instance_variable(FOCUSABLE).map(Ivar::offset), Some(p.focusable.offset()));
            assert_eq!(p.focusable.type_encoding(), tao.instance_variable(FOCUSABLE).expect("有 focusable").type_encoding());
            // TaoWindow 覆写的三个方法 CpmPetPanel 自己都有（换类后不丢行为）
            let own: Vec<String> =
                p.cls.instance_methods().iter().map(|m| m.name().name().to_string_lossy().into_owned()).collect();
            for m in PANEL_REPLICATED_METHODS.iter().chain(&["cancel:"]) {
                assert!(own.iter().any(|o| o == m), "CpmPetPanel 缺 {m}：{own:?}");
            }
            // 再取一次是同一个类（只注册一次）
            assert!(ptr::eq(panel_class().expect("已注册").cls, p.cls));
        }

        /// 补打防激活标记靠的私有方法还在（macOS 拿掉它时这里先红，而不是用户那边别的桌面里点不了桌宠）。
        #[test]
        fn prevents_activation_selector_exists() {
            assert!(NSWindow::class().responds_to(sel!(_setPreventsActivation:)));
            assert!(panel_class().expect("CpmPetPanel 注册成功").cls.responds_to(sel!(_setPreventsActivation:)));
        }
    }
}

/// 把一扇 tao 建的窗口换成非激活面板（NSPanel 子类 CpmPetPanel + NonactivatingPanel + WindowServer 防激活标记，
/// 见 mod panel 上方说明）。指令操作覆盖层（src/overlay.rs）也用它——普通 NSWindow 进不了别的 App 的全屏 Space。
#[cfg(target_os = "macos")]
pub(crate) fn into_nonactivating_panel(
    win: &objc2_app_kit::NSWindow,
    wk: &objc2_web_kit::WKWebView,
) -> Result<String, String> {
    panel::into_nonactivating_panel(win, wk)
}

/// tao 0.35 给每扇窗口用的 NSWindow 子类名（tao/src/platform_impl/macos/window.rs 的 WINDOW_CLASS）。
#[cfg(any(target_os = "macos", test))]
const TAO_WINDOW_CLASS: &str = "TaoWindow";
/// KVO 观察对象时给它生成并换上的动态子类名前缀（`NSKVONotifying_<原类名>`，不加实例变量）。
#[cfg(any(target_os = "macos", test))]
const KVO_CLASS_PREFIX: &str = "NSKVONotifying_";
/// TaoWindow 唯一的实例变量名（CpmPetPanel 声明同名同类型的一个）。
#[cfg(any(target_os = "macos", test))]
const FOCUSABLE_IVAR: &str = "focusable";
/// TaoWindow 覆写、CpmPetPanel 都接住了的方法：TaoWindow 多覆写了别的（tao 升级）就不换类，免得悄悄丢行为。
#[cfg(any(target_os = "macos", test))]
const PANEL_REPLICATED_METHODS: [&str; 3] = ["canBecomeMainWindow", "canBecomeKeyWindow", "sendEvent:"];

/// 换类前从 ObjC 运行时读到的事实（纯数据；判定见 panel_swap_check）。
#[cfg(any(target_os = "macos", test))]
#[derive(Clone, Debug)]
struct PanelSwapFacts {
    /// object_getClass 的类名：被 KVO 观察时是 `NSKVONotifying_TaoWindow`
    class: String,
    /// 去掉 KVO 动态子类之后的类名（应为 TaoWindow），以及这个类自己声明的方法 / 实例变量
    base: String,
    base_methods: Vec<String>,
    base_ivars: Vec<String>,
    /// 是 NSWindow（子类）/ 已经是 NSPanel（子类）
    is_window: bool,
    is_panel: bool,
    /// class_getInstanceSize：当前类 / CpmPetPanel
    size: usize,
    panel_size: usize,
    /// focusable 的 ivar_getOffset：当前类（含父类查找）/ CpmPetPanel
    offset: Option<isize>,
    panel_offset: Option<isize>,
}

/// AppKit 给每扇 NSWindow 的自观察（macOS 26 实测：观察者 NSKVOForwarder，转发给窗口自己；只在窗口 dealloc 时撤）。
#[cfg(any(target_os = "macos", test))]
const WINDOW_LAYER_SELF_OBSERVANCE: &str = "_windowLayerContext";

/// 窗口 observationInfo 的 description 里是不是**只有** `_windowLayerContext` 自观察（换类后它永远不会被撤，见模块 panel 上方 KVO 一条）。
/// 真实格式（macOS 26，换行 / 缩进不定）：
/// `<NSKeyValueObservationInfo 0x…> ( <NSKeyValueObservance 0x…: Observer: 0x…, Key path: _windowLayerContext, Options: <…> Context: 0x…, Property: 0x…> )`。
/// 按 `<NSKeyValueObservance` 切分，每一项的 key path 都必须是它；认不出格式 / 一项都没有 / 有别的 key path → Err（不换类）。Ok = 观察项数。
#[cfg(any(target_os = "macos", test))]
fn only_window_layer_self_observance(desc: &str) -> Result<usize, String> {
    if !desc.trim_start().starts_with("<NSKeyValueObservationInfo") {
        return Err(format!("认不出 observationInfo 的格式：{}", desc.chars().take(80).collect::<String>()));
    }
    let mut count = 0;
    let mut others = Vec::new();
    for item in desc.split("<NSKeyValueObservance").skip(1) {
        count += 1;
        let key = item.split("Key path: ").nth(1).and_then(|rest| rest.split(',').next()).map(str::trim);
        match key {
            Some(WINDOW_LAYER_SELF_OBSERVANCE) => {}
            Some(other) => others.push(other.to_string()),
            None => others.push("（解析不出 key path）".to_string()),
        }
    }
    if count == 0 {
        return Err("observationInfo 非空但解析不出观察项".to_string());
    }
    if !others.is_empty() {
        return Err(format!("除 {WINDOW_LAYER_SELF_OBSERVANCE} 自观察外还有 {others:?}"));
    }
    Ok(count)
}

/// 能不能把窗口对象的类换成 CpmPetPanel（模块 panel 上方的安全前提逐条核）。Err = 不换的原因（记壳日志）。
#[cfg(any(target_os = "macos", test))]
fn panel_swap_check(f: &PanelSwapFacts) -> Result<(), String> {
    if !f.is_window {
        return Err(format!("窗口对象的类 {} 不是 NSWindow", f.class));
    }
    if f.is_panel {
        return Err(format!("窗口对象已经是 NSPanel（{}），不再换", f.class));
    }
    if f.base != TAO_WINDOW_CLASS {
        return Err(format!("窗口类是 {}，不是 tao 的 {TAO_WINDOW_CLASS}（tao 升级过？）", f.base));
    }
    if f.class != f.base && f.class != format!("{KVO_CLASS_PREFIX}{}", f.base) {
        return Err(format!("窗口对象的类是 {}，既不是 {} 也不是它的 KVO 子类", f.class, f.base));
    }
    if f.base_ivars.len() != 1 || f.base_ivars[0] != FOCUSABLE_IVAR {
        return Err(format!("{TAO_WINDOW_CLASS} 的实例变量是 {:?}，不是只有 {FOCUSABLE_IVAR}（tao 升级过？）", f.base_ivars));
    }
    let extra: Vec<&str> =
        f.base_methods.iter().map(String::as_str).filter(|m| !PANEL_REPLICATED_METHODS.contains(m)).collect();
    if !extra.is_empty() {
        return Err(format!("{TAO_WINDOW_CLASS} 还覆写了 {extra:?}，换类会丢掉这些行为（tao 升级过？）"));
    }
    if f.size < f.panel_size {
        return Err(format!("实例大小不够：{} 是 {} 字节，CpmPetPanel 要 {} 字节", f.class, f.size, f.panel_size));
    }
    match (f.offset, f.panel_offset) {
        (Some(a), Some(b)) if a == b => Ok(()),
        (a, b) => Err(format!("{FOCUSABLE_IVAR} 偏移对不上：{} {a:?}，CpmPetPanel {b:?}", f.class)),
    }
}

/// 日志里「跟随所有桌面」的说法。
fn workspaces_label(all_workspaces: bool) -> &'static str {
    if all_workspaces {
        "跟随所有桌面"
    } else {
        "只在当前桌面"
    }
}

/// macOS：桌宠窗口该有的 collectionBehavior（在当前值上改，别的位原样保留）：总是带 FullScreenAuxiliary（全屏应用的 Space 里也能显示）
/// 与 IgnoresCycle（⌘` 轮换窗口时跳过）；CanJoinAllSpaces 按 all_workspaces 加上或**摘掉**——只加不摘的话，运行中把
/// allWorkspaces 改成 false 不会生效（tao 只在建窗时按 visible_on_all_workspaces 设过一次）。
#[cfg(target_os = "macos")]
fn pet_collection_behavior(
    current: objc2_app_kit::NSWindowCollectionBehavior,
    all_workspaces: bool,
) -> objc2_app_kit::NSWindowCollectionBehavior {
    use objc2_app_kit::NSWindowCollectionBehavior as B;
    let mut b = current | B::FullScreenAuxiliary | B::IgnoresCycle;
    b.set(B::CanJoinAllSpaces, all_workspaces);
    b
}

/// 窗口建好之后按 all_workspaces 重设 collectionBehavior（主线程；与 prepare_native 同一套位）：pet 行改了 allWorkspaces，
/// 或刚改过层级（set_always_on_top）时调。改层级后这一下是防御性的：tao 0.35 的 set_always_on_top 只是把 setLevel 异步派到
/// 主队列、本身不碰 collectionBehavior；AppKit 只是在没显式指定时按层级给 Exposé / ⌘` 两组取默认值（IgnoresCycle 这里显式写了），
/// 「所有桌面」那一组与层级无关。返回是否设成（拿不到 NSWindow 时 false）。
#[cfg(target_os = "macos")]
fn reapply_collection_behavior(w: &WebviewWindow<Wry>, all_workspaces: bool) -> bool {
    crate::appearance::platform::with_views(w, move |win, _, _, _| {
        win.setCollectionBehavior(pet_collection_behavior(win.collectionBehavior(), all_workspaces));
    })
    .is_some()
}

/// 其它平台没有 collectionBehavior：走 Tauri 的 set_visible_on_all_workspaces（Linux = 窗口 stick / unstick；Windows 不出包）。
#[cfg(not(target_os = "macos"))]
fn reapply_collection_behavior(w: &WebviewWindow<Wry>, all_workspaces: bool) -> bool {
    w.set_visible_on_all_workspaces(all_workspaces).is_ok()
}

/// 显示但不抢焦点、不激活 App（等价 Electron showInactive）。tao 的 show() 是 makeKeyAndOrderFront，会抢焦点，不能用。
#[cfg(target_os = "macos")]
fn order_front(w: &WebviewWindow<Wry>) {
    if crate::appearance::platform::with_views(w, |win, _, _, _| win.orderFrontRegardless()).is_none() {
        let _ = w.show();
    }
}

#[cfg(not(target_os = "macos"))]
fn order_front(w: &WebviewWindow<Wry>) {
    let _ = w.show();
}

/// 桌宠刚上屏：过一会儿读回非激活面板在 WindowServer 上的防激活标记，记壳日志（标记要等上屏后过一拍才同步过去；
/// 为什么要有这个标记见 panel::prevent_activation）。不是非激活面板 / 读不到标记就不记。
#[cfg(target_os = "macos")]
fn check_activation_tag_later(shell: &ShellState, app: &AppHandle) {
    let s = shell.clone();
    let h = app.clone();
    thread::spawn(move || {
        thread::sleep(ACTIVATION_CHECK_DELAY);
        let h2 = h.clone();
        let _ = h.run_on_main_thread(move || {
            let Some(w) = h2.get_webview_window(PET) else { return };
            match crate::appearance::platform::with_views(&w, |win, _, _, _| panel::activation_tag(win)).flatten() {
                Some(Ok(tags)) => s.note(&format!("桌宠：WindowServer 防激活标记在（窗口标记 {tags:#x}），点桌宠不激活 App")),
                Some(Err(tags)) => s.note(&format!(
                    "桌宠：⚠ WindowServer 上没有防激活标记（窗口标记 {tags:#x}），别的桌面 / 全屏 Space 里点桌宠可能没反应"
                )),
                None => {}
            }
        });
    });
}

#[cfg(not(target_os = "macos"))]
fn check_activation_tag_later(_shell: &ShellState, _app: &AppHandle) {}

fn install_window_events(shell: &ShellState, app: &AppHandle, w: &WebviewWindow<Wry>) {
    let s = shell.clone();
    let h = app.clone();
    w.on_window_event(move |event| match event {
        WindowEvent::Moved(_) | WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => eval_pet(&h, LAYOUT_JS),
        // 用户关不了它（无边框、不可关闭，⌘W 只会响一声），这里是保险：拦下来只隐藏，并保证主窗口可见
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            s.show_main(&h, "桌宠窗口收到关闭请求");
            s.pet.stop_stream();
            if let Some(p) = h.get_webview_window(PET) {
                let _ = p.hide();
            }
            s.note("桌宠窗口收到关闭请求：不关，只隐藏（再显示：菜单栏「窗口 › 显示桌宠」）");
        }
        WindowEvent::Destroyed => {
            s.pet.lock().win.destroying = false;
            s.note("桌宠窗口已销毁");
        }
        _ => {}
    });
}

fn on_page_load(shell: &ShellState, w: &WebviewWindow<Wry>, payload: &PageLoadPayload<'_>) {
    if payload.event() != PageLoadEvent::Finished {
        return;
    }
    // 新文档：下一拍无论光标动没动都发一次 onCursor，再补一次 onLayout（页面也会自己 pet_get_layout）
    shell.pet.lock().win.last_cursor = None;
    shell.note(&format!("桌宠页面加载完成 {}", payload.url()));
    let _ = w.eval(LAYOUT_JS);
}

fn eval_pet(app: &AppHandle, js: &str) {
    if let Some(w) = app.get_webview_window(PET) {
        let _ = w.eval(js);
    }
}

// ─── 光标流（后台线程按拍投递，主线程采样）──────────────────────────

/// 一次采样：光标（屏幕逻辑坐标）与窗口矩形（逻辑像素）。
struct Sample {
    cursor: (f64, f64),
    window: Rect,
}

impl Sample {
    fn inside(&self) -> bool {
        self.window.contains(self.cursor)
    }
}

/// 主线程：读光标与窗口几何，换成逻辑像素。
fn sample(app: &AppHandle, w: &WebviewWindow<Wry>) -> Option<Sample> {
    let scale = w.scale_factor().ok().filter(|s| *s > 0.0)?;
    let pos = w.outer_position().ok()?;
    let size = w.outer_size().ok()?;
    let cursor = app.cursor_position().ok()?;
    let cs = cursor_scale(app, scale);
    Some(Sample {
        cursor: (cursor.x / cs, cursor.y / cs),
        window: Rect {
            x: f64::from(pos.x) / scale,
            y: f64::from(pos.y) / scale,
            w: f64::from(size.width) / scale,
            h: f64::from(size.height) / scale,
        },
    })
}

/// 光标物理坐标 → 逻辑坐标的倍率。macOS：tao 的 cursor_position 是把 NSEvent.mouseLocation（点）按**主显示器**倍率换成的物理像素，
/// 除回主显示器倍率就是精确的点坐标（窗口在别的倍率的屏上也一样）。其它平台光标是虚拟屏物理像素，按窗口倍率近似（Windows 不出包）。
#[cfg(target_os = "macos")]
fn cursor_scale(app: &AppHandle, window_scale: f64) -> f64 {
    app.primary_monitor().ok().flatten().map(|m| m.scale_factor()).filter(|s| *s > 0.0).unwrap_or(window_scale)
}

#[cfg(not(target_os = "macos"))]
fn cursor_scale(_app: &AppHandle, window_scale: f64) -> f64 {
    window_scale
}

/// 桌宠可见时确保光标流在跑（已经在跑就不动）。
fn ensure_stream(shell: &ShellState, app: &AppHandle) {
    {
        let mut g = shell.pet.lock();
        if g.win.streaming {
            return;
        }
        g.win.streaming = true;
        g.win.last_cursor = None;
    }
    let gen = shell.pet.stream_gen.fetch_add(1, Ordering::SeqCst) + 1;
    let s = shell.clone();
    let h = app.clone();
    thread::spawn(move || loop {
        thread::sleep(CURSOR_INTERVAL);
        if s.pet.stream_gen.load(Ordering::SeqCst) != gen || s.quitting.load(Ordering::SeqCst) {
            return;
        }
        if s.pet.tick_pending.swap(true, Ordering::SeqCst) {
            continue; // 上一拍还没在主线程跑：不堆积
        }
        let s2 = s.clone();
        let h2 = h.clone();
        let posted = h.run_on_main_thread(move || {
            s2.pet.tick_pending.store(false, Ordering::SeqCst);
            tick(&s2, &h2, gen);
        });
        if posted.is_err() {
            s.pet.tick_pending.store(false, Ordering::SeqCst);
            return;
        }
    });
}

/// 主线程的一拍：光标或窗口位置变了就告诉页面；光标在窗口外且没在拖动 → 确保整窗穿透（只在状态变化时调）。
fn tick(shell: &ShellState, app: &AppHandle, gen: u64) {
    let pet = &shell.pet;
    if pet.stream_gen.load(Ordering::SeqCst) != gen || shell.quitting.load(Ordering::SeqCst) {
        return;
    }
    let Some(w) = app.get_webview_window(PET) else { return };
    if !w.is_visible().unwrap_or(false) {
        return; // ⌘H 隐藏整个 App 时也会走到这里：等它回来
    }
    let Some(s) = sample(app, &w) else { return };
    let now = Instant::now();
    let (send, force) = {
        let mut g = pet.lock();
        let key = [round2(s.cursor.0), round2(s.cursor.1), round2(s.window.x), round2(s.window.y)];
        let send = g.win.last_cursor != Some(key);
        if send {
            g.win.last_cursor = Some(key);
        }
        let force = !s.inside() && !g.win.ignoring && !g.win.dragging(now);
        if force {
            g.win.ignoring = true;
        }
        (send.then_some(key), force)
    };
    if force {
        let _ = w.set_ignore_cursor_events(true);
    }
    if let Some([sx, sy, wx, wy]) = send {
        let _ = w.eval(cursor_js(sx, sy, wx, wy));
    }
}

// ─── 显示器 ──────────────────────────────────────────────────────────

/// Tauri 的显示器几何（物理像素，按**该显示器自己**的倍率换算）→ 逻辑像素。
fn monitor_geom(m: &Monitor) -> MonitorGeom {
    let s = if m.scale_factor() > 0.0 { m.scale_factor() } else { 1.0 };
    let (p, z, wa) = (m.position(), m.size(), m.work_area());
    MonitorGeom {
        bounds: Rect { x: f64::from(p.x) / s, y: f64::from(p.y) / s, w: f64::from(z.width) / s, h: f64::from(z.height) / s },
        work: Rect {
            x: f64::from(wa.position.x) / s,
            y: f64::from(wa.position.y) / s,
            w: f64::from(wa.size.width) / s,
            h: f64::from(wa.size.height) / s,
        },
    }
}

fn monitors(app: &AppHandle) -> Vec<MonitorGeom> {
    app.available_monitors().map(|v| v.iter().map(monitor_geom).collect()).unwrap_or_default()
}

/// 主显示器的工作区（拿不到就第一块屏，再不行给个常见尺寸兜底）。
fn primary_work(app: &AppHandle, geoms: &[MonitorGeom]) -> Rect {
    app.primary_monitor()
        .ok()
        .flatten()
        .map(|m| monitor_geom(&m).work)
        .or_else(|| geoms.first().map(|m| m.work))
        .unwrap_or(Rect { x: 0.0, y: 0.0, w: 1440.0, h: 900.0 })
}

/// 点（通常是窗口中心）所在显示器的工作区；不在任何屏上取最近的一块，没有显示器信息时用主显示器。
fn work_at(app: &AppHandle, geoms: &[MonitorGeom], p: (f64, f64)) -> Rect {
    pick_monitor(p, geoms).map(|i| geoms[i].work).unwrap_or_else(|| primary_work(app, geoms))
}

/// 桌宠窗口此刻的矩形（逻辑像素）。壳刚请求、还没生效的位置 / 尺寸优先（窗口移动 / 改尺寸是异步的）。
fn current_rect(shell: &ShellState, w: &WebviewWindow<Wry>) -> Result<Rect, String> {
    let scale = w.scale_factor().map_err(|e| e.to_string())?;
    let scale = if scale > 0.0 { scale } else { 1.0 };
    let pos = w.outer_position().map_err(|e| e.to_string())?;
    let size = w.outer_size().map_err(|e| e.to_string())?;
    let mut r = Rect {
        x: f64::from(pos.x) / scale,
        y: f64::from(pos.y) / scale,
        w: f64::from(size.width) / scale,
        h: f64::from(size.height) / scale,
    };
    let g = shell.pet.lock();
    if let Some((x, y, _)) = g.win.pending_move.filter(|p| p.2.elapsed() < PENDING_FRESH) {
        r.x = x;
        r.y = y;
    }
    if let Some((pw, ph, _)) = g.win.pending_size.filter(|p| p.2.elapsed() < PENDING_FRESH) {
        r.w = pw;
        r.h = ph;
    }
    Ok(r)
}

// ─── 主窗口联动 ──────────────────────────────────────────────────────

/// 桌宠窗口此刻看得见（存在、没在销毁、可见）。
pub fn pet_visible(shell: &ShellState, app: &AppHandle) -> bool {
    !shell.pet.destroying() && app.get_webview_window(PET).is_some_and(|w| w.is_visible().unwrap_or(false))
}

fn main_visible(app: &AppHandle) -> bool {
    app.get_webview_window(MAIN).is_some_and(|w| w.is_visible().unwrap_or(false))
}

/// 显示并聚焦主窗口（最小化的也拿回来）。
fn show_main_now(app: &AppHandle) {
    if let Some(m) = app.get_webview_window(MAIN) {
        let _ = m.unminimize();
        let _ = m.show();
        let _ = m.set_focus();
    }
}

/// 隐藏主窗口——只在桌宠看得见时（应用不能没有任何可见窗口）。
pub fn hide_main(shell: &ShellState, app: &AppHandle, why: &str) {
    if !pet_visible(shell, app) {
        shell.note(&format!("{why}：桌宠没显示，不隐藏主窗口（应用不能没有可见窗口），忽略"));
        return;
    }
    if let Some(m) = app.get_webview_window(MAIN) {
        let _ = m.hide();
        shell.note(&format!("{why}：隐藏主窗口（点程序坞图标 / 桌宠菜单「显示主面板」恢复，⌘Q 退出）"));
    }
}

fn toggle_main(shell: &ShellState, app: &AppHandle) {
    if main_visible(app) {
        hide_main(shell, app, "桌宠菜单「隐藏主面板」");
    } else {
        show_main_now(app);
        shell.note("桌宠菜单「显示主面板」");
    }
}

/// 主窗口 CloseRequested（主线程）：桌宠可见 → 拦下、只隐藏主窗口；有桌宠窗口但看不见 → 拦下并退出 App
/// （原来「关窗口 = 退出」靠的是关掉最后一个窗口，藏着的桌宠窗口还在就不会触发）；没有桌宠窗口 → 不管（照旧退出）。
pub fn on_main_close_requested(shell: &ShellState, app: &AppHandle, api: &CloseRequestApi) {
    if shell.quitting.load(Ordering::SeqCst) || app.get_webview_window(PET).is_none() {
        return;
    }
    api.prevent_close();
    if pet_visible(shell, app) {
        if let Some(m) = app.get_webview_window(MAIN) {
            let _ = m.hide();
        }
        shell.note("关闭主窗口 = 隐藏（桌宠还在；点程序坞图标 / 桌宠菜单「显示主面板」恢复，⌘Q 退出）");
    } else {
        shell.note("关闭主窗口：桌宠窗口没显示，照原来的口径退出 App");
        app.exit(0);
    }
}

/// 菜单栏「窗口 › 显示桌宠 / 隐藏桌宠」：在主窗口页面里写 pet.pinMode（只在本机服务就绪时）。
/// 写成功后 sidecar 打新的 pet 行，reconcile 随之显示 / 隐藏；「显示」另外立即 reconcile 一次——
/// 桌宠窗口若因关闭请求之类被藏起来而配置没变，写同样的值不会有新 pet 行，这一次 reconcile 会把它重新显示出来。
pub fn put_pin_mode(shell: &ShellState, app: &AppHandle, pin: PinMode, why: &str) {
    if shell.ready_base().is_none() {
        shell.note(&format!("{why}：本机服务未就绪，忽略"));
        return;
    }
    let disabled = shell.pet.lock().desired.is_some_and(|(_, d)| !d.enabled);
    if pin != PinMode::Hidden && disabled {
        shell.note(&format!("{why}：桌宠在设置里关着（pet.enabled=false），只改 pinMode 不会显示——到「设置 › 桌宠」打开"));
    }
    shell.note(&format!(
        "{why}：在主窗口页面里 PUT /api/v1/config/pet {{\"values\":{{\"pinMode\":\"{}\"}}}}（失败只在页面控制台告警；配置文件锁住时 400）",
        pin.as_str()
    ));
    crate::eval_main(app, config_put_js(pin));
    if pin != PinMode::Hidden {
        shell.reconcile_pet_later(app, "菜单栏「显示桌宠」");
    }
}

/// 桌宠右键菜单的事件（id 已去掉 `pet:` 前缀）：四项壳自己处理，其余交给页面。
pub fn on_menu_command(shell: &ShellState, app: &AppHandle, cmd: &str) {
    match cmd {
        "toggle-main" => toggle_main(shell, app),
        "open-chat" => {
            show_main_now(app);
            shell.deep_link(app, "chat");
        }
        "open-settings" => {
            show_main_now(app);
            shell.deep_link(app, "settings?g=pet");
        }
        "quit" => {
            shell.note("桌宠菜单「退出 CPM-o Desktop」");
            app.exit(0);
        }
        other => eval_pet(app, &command_js(other)),
    }
}

/// ExitRequested：退出前桌宠窗口也先藏起来、停光标流。
pub fn hide_for_exit(shell: &ShellState, app: &AppHandle) {
    shell.pet.stop_stream();
    if let Some(w) = app.get_webview_window(PET) {
        let _ = w.hide();
    }
}

// ─── 右键菜单 ────────────────────────────────────────────────────────

/// pet_popup_menu 的 roles 列表项。
#[derive(Deserialize, Clone, Debug)]
pub struct PetRole {
    pub id: String,
    #[serde(default)]
    pub name: String,
}

struct MenuArgs {
    active: bool,
    muted: bool,
    speaking: bool,
    main_visible: bool,
    pin: Option<PinMode>,
    scale: f64,
    role: String,
    roles: Vec<PetRole>,
    /// 桌宠模式（pet.mode：duplex / cua）；老页面不带 = 不出「模式」子菜单。
    mode: Option<String>,
}

/// 主线程：按契约 §5 建原生菜单，在光标处弹出（阻塞到菜单关掉；点了哪项由菜单事件 → main.rs on_menu → on_menu_command 处理）。
/// 文案按当前菜单语言取（main.rs desktop_report_locale 报来的界面语言；id 一律不变）。
fn popup_menu(app: &AppHandle, a: MenuArgs, lang: crate::menu_i18n::Lang) -> tauri::Result<()> {
    let Some(w) = app.get_webview_window(PET) else { return Ok(()) };
    let t = crate::menu_i18n::texts(lang);
    // 主面板显示与否以壳实际查到的为准（页面传来的只是它的猜测）
    let main_visible = app.get_webview_window(MAIN).and_then(|m| m.is_visible().ok()).unwrap_or(a.main_visible);
    let item = |id: &str, text: &str, enabled: bool| MenuItem::with_id(app, menu_id(id), text, enabled, None::<&str>);
    // radio 用打勾模拟（muda 没有 radio 项）
    let check = |id: &str, text: &str, enabled: bool, checked: bool| {
        CheckMenuItem::with_id(app, menu_id(id), text, enabled, checked, None::<&str>)
    };

    let roles = Submenu::new(app, t.roles_menu, !a.roles.is_empty())?;
    for r in &a.roles {
        let label = if r.name.trim().is_empty() { r.id.as_str() } else { r.name.as_str() };
        roles.append(&check(&format!("role:{}", r.id), label, true, r.id == a.role)?)?;
    }
    let size = Submenu::new(app, t.size_menu, true)?;
    let current = nearest_scale(a.scale);
    for n in SCALE_STEPS {
        size.append(&check(&format!("scale:{n}"), t.size(n), true, n == current)?)?;
    }
    let pin = Submenu::with_items(
        app,
        t.pin_menu,
        true,
        &[
            &check("pin:always_on_top", t.pin_always_on_top, true, a.pin == Some(PinMode::AlwaysOnTop))?,
            &check("pin:desktop", t.pin_desktop, true, a.pin == Some(PinMode::Desktop))?,
        ],
    )?;
    let menu = Menu::with_items(
        app,
        &[
            &item("toggle-conversation", if a.active { t.end_conversation } else { t.start_conversation }, true)?,
            &item("interrupt", t.interrupt, a.speaking)?,
            &check("toggle-mute", if a.muted { t.unmute } else { t.mute }, a.active, a.muted)?,
            &PredefinedMenuItem::separator(app)?,
            &item("toggle-main", if main_visible { t.hide_main } else { t.show_main }, true)?,
            &item("open-chat", t.open_chat, true)?,
            &PredefinedMenuItem::separator(app)?,
        ],
    )?;
    // 「模式」子菜单（mode:duplex / mode:cua，由页面处理）：页面带了 mode 才出
    if let Some(mode) = a.mode.as_deref() {
        let modes = Submenu::with_items(
            app,
            t.mode_menu,
            true,
            &[
                &check("mode:duplex", t.mode_duplex, true, mode == "duplex")?,
                &check("mode:cua", t.mode_cua, true, mode == "cua")?,
            ],
        )?;
        menu.append(&modes)?;
    }
    menu.append_items(&[
        &roles,
        &size,
        &pin,
        &item("pin:hidden", t.hide_pet, true)?,
        &PredefinedMenuItem::separator(app)?,
        &item("open-settings", t.pet_settings, true)?,
        &item("quit", t.quit_app, true)?,
    ])?;
    w.popup_menu(&menu)
}

// ─── 页面 → 壳命令（契约 §4；capabilities/pet.json 只授予 pet 窗口）─────────
//
// 参数按 Tauri 惯例逐个声明：Tauri 默认把 snake_case 形参映射成 camelCase 键（main_visible → mainVisible、pin_mode → pinMode），
// 页面直接 `invoke('pet_move_to', { x, y })`，与契约表一字不差。同步命令在主线程执行。

/// pet_get_layout 的返回值（逻辑像素；workArea = 窗口中心所在显示器的工作区；virtual* = 全部显示器工作区的水平并集）。
#[derive(Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PetLayout {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub work_area_x: f64,
    pub work_area_y: f64,
    pub work_area_w: f64,
    pub work_area_h: f64,
    pub virtual_min_x: f64,
    pub virtual_max_right: f64,
    pub scale: f64,
}

/// pet_drag_end 的返回值。
#[derive(Serialize, Clone, Copy, PartialEq, Debug)]
pub struct PetPoint {
    pub x: f64,
    pub y: f64,
}

/// 光标在窗口内时设整窗穿透；光标在窗口外时不采纳（壳保持穿透），拖动中光标短暂出界也不改。
#[tauri::command]
pub fn pet_set_passthrough(app: AppHandle, shell: State<'_, ShellState>, ignore: bool) {
    let Some(w) = app.get_webview_window(PET) else { return };
    let Some(s) = sample(&app, &w) else { return };
    let target = {
        let mut g = shell.pet.lock();
        let target = if s.inside() {
            ignore
        } else if g.win.dragging(Instant::now()) {
            g.win.ignoring
        } else {
            true
        };
        if target == g.win.ignoring {
            return;
        }
        g.win.ignoring = target;
        target
    };
    let _ = w.set_ignore_cursor_events(target);
}

#[tauri::command]
pub fn pet_get_layout(app: AppHandle, shell: State<'_, ShellState>) -> Result<PetLayout, String> {
    let w = app.get_webview_window(PET).ok_or_else(|| "桌宠窗口不存在".to_string())?;
    let r = current_rect(shell.inner(), &w)?;
    let scale = w.scale_factor().map_err(|e| e.to_string())?;
    let geoms = monitors(&app);
    let work = work_at(&app, &geoms, r.center());
    let (virtual_min_x, virtual_max_right) = virtual_span(&geoms).unwrap_or((work.x, work.right()));
    Ok(PetLayout {
        x: r.x,
        y: r.y,
        width: r.w,
        height: r.h,
        work_area_x: work.x,
        work_area_y: work.y,
        work_area_w: work.w,
        work_area_h: work.h,
        virtual_min_x,
        virtual_max_right,
        scale,
    })
}

/// 拖动中高频调用：移动窗口到逻辑坐标，不落盘。
#[tauri::command]
pub fn pet_move_to(app: AppHandle, shell: State<'_, ShellState>, x: f64, y: f64) {
    if !(x.is_finite() && y.is_finite()) {
        return;
    }
    let Some(w) = app.get_webview_window(PET) else { return };
    {
        let mut g = shell.pet.lock();
        let now = Instant::now();
        g.win.pending_move = Some((x, y, now));
        g.win.drag_until = Some(now + DRAG_GRACE);
    }
    let _ = w.set_position(LogicalPosition::new(x, y));
}

/// 拖动结束：y 钳进窗口所在显示器的工作区（x 不吸附，落在哪是哪），写 pet-state.json，返回最终位置。
#[tauri::command]
pub fn pet_drag_end(app: AppHandle, shell: State<'_, ShellState>) -> Result<PetPoint, String> {
    let w = app.get_webview_window(PET).ok_or_else(|| "桌宠窗口不存在".to_string())?;
    let shell = shell.inner();
    let cur = current_rect(shell, &w)?;
    let work = work_at(&app, &monitors(&app), cur.center());
    let (x, y) = (cur.x, clamp_start(cur.y, cur.h, work.y, work.bottom()));
    {
        let mut g = shell.pet.lock();
        g.win.drag_until = None;
        g.win.pending_move = Some((x, y, Instant::now()));
        g.win.restored = true; // 用户放的位置：之后第一次定尺寸也不再挪回默认角
        g.pos = Some((x, y));
    }
    if y != cur.y {
        let _ = w.set_position(LogicalPosition::new(x, y));
    }
    if let Err(e) = shell.pet.persist() {
        shell.note(&format!("桌宠：写 {} 失败（{e}），下次启动不会记得这个位置", shell.pet.state_file().display()));
    }
    Ok(PetPoint { x, y })
}

/// 改窗口大小（逻辑像素）：高度不超过工作区高 − 8，底边与水平中心不动（页面第一次定尺寸见 Anchor），钳回屏内，写盘。
#[tauri::command]
pub fn pet_set_size(app: AppHandle, shell: State<'_, ShellState>, width: f64, height: f64) {
    let shell = shell.inner();
    if !(width.is_finite() && height.is_finite() && width >= 1.0 && height >= 1.0) {
        shell.note(&format!("桌宠：pet_set_size 参数不合法（{width}×{height}），忽略"));
        return;
    }
    let Some(w) = app.get_webview_window(PET) else { return };
    let Ok(cur) = current_rect(shell, &w) else { return };
    let geoms = monitors(&app);
    let work = work_at(&app, &geoms, cur.center());
    let span = virtual_span(&geoms).unwrap_or((work.x, work.right()));
    let anchor = {
        let g = shell.pet.lock();
        anchor_for(g.win.sized, g.win.restored)
    };
    let next = fit_window(cur, width, height, anchor, work, span);
    {
        let mut g = shell.pet.lock();
        let now = Instant::now();
        g.win.sized = true;
        g.win.pending_move = Some((next.x, next.y, now));
        g.win.pending_size = Some((next.w, next.h, now));
        g.pos = Some((next.x, next.y));
    }
    // 两个调用都异步派发到主队列、按顺序执行：先改尺寸（AppKit 保持左下角）再定左上角
    let _ = w.set_size(LogicalSize::new(next.w, next.h));
    let _ = w.set_position(LogicalPosition::new(next.x, next.y));
    if (next.w - cur.w).abs() >= 0.5 || (next.h - cur.h).abs() >= 0.5 {
        shell.note(&format!(
            "桌宠：窗口尺寸 {}×{} → {}×{}（请求 {}×{}，{anchor:?}），位置 {},{}",
            js_num(cur.w),
            js_num(cur.h),
            js_num(next.w),
            js_num(next.h),
            js_num(width),
            js_num(height),
            js_num(next.x),
            js_num(next.y)
        ));
    }
    if let Err(e) = shell.pet.persist() {
        shell.note(&format!("桌宠：写 {} 失败（{e}），下次启动不会记得这个位置", shell.pet.state_file().display()));
    }
}

/// 在光标处弹原生右键菜单。async：建菜单 + 弹出投递到主线程跑（菜单是模态的，不嵌在同步命令的 IPC 回调里），
/// 菜单关掉后才返回（与 Tauri 自带的 menu.popup() 一致；等待占的是 async 运行时的一个工作线程，不是主线程）。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn pet_popup_menu(
    app: AppHandle,
    active: bool,
    muted: bool,
    speaking: bool,
    main_visible: bool,
    pin_mode: String,
    scale: f64,
    role: String,
    roles: Option<Vec<PetRole>>,
    mode: Option<String>,
) -> Result<(), String> {
    let args = MenuArgs {
        active,
        muted,
        speaking,
        main_visible,
        pin: PinMode::parse(&pin_mode),
        scale,
        role,
        roles: roles.unwrap_or_default(),
        mode,
    };
    let lang = app.state::<ShellState>().menu_lang();
    let h = app.clone();
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(popup_menu(&h, args, lang).map_err(|e| e.to_string()));
    })
    .map_err(|e| e.to_string())?;
    let result = rx.recv().unwrap_or_else(|_| Err("主线程没有执行弹菜单（App 正在退出？）".to_string()));
    if let Err(e) = &result {
        app.state::<ShellState>().note(&format!("桌宠：弹右键菜单失败（{e}）"));
    }
    result
}

/// 显示并聚焦主窗口；带 route 时导航到 `<base>/<route>`（只接受本机服务同源的相对路由）。
#[tauri::command]
pub fn pet_show_main(app: AppHandle, shell: State<'_, ShellState>, route: Option<String>) {
    let shell = shell.inner();
    show_main_now(&app);
    let Some(route) = route.filter(|r| !r.trim().is_empty()) else {
        shell.note("桌宠页：显示主面板");
        return;
    };
    let Some(base) = shell.ready_base() else {
        shell.note(&format!("桌宠页：显示主面板（本机服务未就绪，忽略路由 {route}）"));
        return;
    };
    match route_url(&base, &route) {
        Ok(url) => {
            shell.note(&format!("桌宠页：显示主面板 → {url}"));
            crate::navigate(&app, url);
        }
        Err(why) => shell.note(&format!("桌宠页：显示主面板，忽略路由 {route:?}（{why}）")),
    }
}

/// 隐藏主窗口（桌宠可见时才允许；否则忽略并记日志）。
#[tauri::command]
pub fn pet_hide_main(app: AppHandle, shell: State<'_, ShellState>) {
    hide_main(shell.inner(), &app, "桌宠页请求隐藏主面板");
}

/// 退出应用（走既有 ExitRequested 收尾）。
#[tauri::command]
pub fn pet_quit(app: AppHandle, shell: State<'_, ShellState>) {
    shell.note("桌宠页请求退出 App");
    app.exit(0);
}

#[cfg(test)]
mod tests {
    use super::*;

    const ON_TOP: PetDesired = PetDesired { enabled: true, pin_mode: PinMode::AlwaysOnTop, start_with_main_hidden: false, all_workspaces: true };
    const OFF: PetDesired = PetDesired { enabled: false, pin_mode: PinMode::Hidden, start_with_main_hidden: false, all_workspaces: true };

    fn rect(x: f64, y: f64, w: f64, h: f64) -> Rect {
        Rect { x, y, w, h }
    }

    #[test]
    fn line_parsing() {
        // 契约原文
        assert_eq!(parse_line(r#"{"enabled":true,"pinMode":"always_on_top","startWithMainHidden":false,"allWorkspaces":true}"#), Ok(ON_TOP));
        assert_eq!(
            parse_line(r#"{"enabled":true,"pinMode":"always_on_top","startWithMainHidden":false,"allWorkspaces":false}"#),
            Ok(PetDesired { all_workspaces: false, ..ON_TOP })
        );
        // 老 sidecar 的三键行：allWorkspaces 缺键 = 跟随所有桌面（行为与加这个键之前一样）
        assert_eq!(parse_line(r#"{"enabled":true,"pinMode":"always_on_top","startWithMainHidden":false}"#), Ok(ON_TOP));
        assert_eq!(
            parse_line(r#" {"enabled":true,"pinMode":"desktop","startWithMainHidden":true,"extra":1} "#),
            Ok(PetDesired { pin_mode: PinMode::Desktop, start_with_main_hidden: true, ..ON_TOP })
        );
        // 缺键 / null → false / hidden / false / true
        assert_eq!(parse_line("{}"), Ok(OFF));
        assert_eq!(parse_line(r#"{"enabled":true}"#), Ok(PetDesired { pin_mode: PinMode::Hidden, ..ON_TOP }));
        assert_eq!(parse_line(r#"{"enabled":null,"pinMode":null,"startWithMainHidden":null,"allWorkspaces":null}"#), Ok(OFF));
        // 类型不对 / 不认识的 pinMode / 坏 JSON / 不是对象 → 报错
        assert!(parse_line(r#"{"enabled":"yes","pinMode":"desktop"}"#).is_err());
        assert!(parse_line(r#"{"enabled":true,"pinMode":"floating"}"#).is_err());
        assert!(parse_line(r#"{"enabled":true,"pinMode":1}"#).is_err());
        assert!(parse_line(r#"{"enabled":true,"startWithMainHidden":0}"#).is_err());
        assert!(parse_line(r#"{"enabled":true,"allWorkspaces":"no"}"#).is_err());
        assert!(parse_line(r#"{"enabled":true,"allWorkspaces":0}"#).is_err());
        assert!(parse_line(r#"{"enabled":true"#).is_err());
        assert!(parse_line("[true]").is_err());
        assert!(parse_line("\"pet\"").is_err());
        assert!(parse_line("").is_err());
    }

    #[test]
    fn desired_helpers() {
        assert!(ON_TOP.visible());
        assert!(!OFF.visible());
        assert!(!PetDesired { pin_mode: PinMode::Hidden, ..ON_TOP }.visible());
        let hidden_main = PetDesired { start_with_main_hidden: true, ..ON_TOP };
        assert!(hidden_main.starts_main_hidden());
        assert!(!PetDesired { pin_mode: PinMode::Hidden, ..hidden_main }.starts_main_hidden(), "桌宠藏着就不能先藏主窗口");
        assert!(!PetDesired { enabled: false, ..hidden_main }.starts_main_hidden());
        assert!(!ON_TOP.starts_main_hidden());
        assert_eq!(ON_TOP.json(), r#"{"enabled":true,"pinMode":"always_on_top","startWithMainHidden":false,"allWorkspaces":true}"#);
        assert_eq!(
            PetDesired { all_workspaces: false, ..OFF }.json(),
            r#"{"enabled":false,"pinMode":"hidden","startWithMainHidden":false,"allWorkspaces":false}"#
        );
        // json() 就是 pet 行的内容：解析回来不变
        for d in [ON_TOP, OFF, PetDesired { all_workspaces: false, pin_mode: PinMode::Desktop, ..ON_TOP }] {
            assert_eq!(parse_line(&d.json()), Ok(d));
        }
        for p in [PinMode::AlwaysOnTop, PinMode::Desktop, PinMode::Hidden] {
            assert_eq!(PinMode::parse(p.as_str()), Some(p));
        }
    }

    #[test]
    fn state_file_roundtrip() {
        let dir = std::env::temp_dir().join(format!("cpm-pet-state-test-{}", std::process::id()));
        let file = dir.join(STATE_FILE);
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(read_state(&file), None, "没有文件 = 无");

        let with_pos = PetFile { desired: PetDesired { start_with_main_hidden: true, ..ON_TOP }, pos: Some((1200.5, -33.25)) };
        write_state(&file, &with_pos).unwrap();
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            "{\"v\":1,\"enabled\":true,\"pinMode\":\"always_on_top\",\"startWithMainHidden\":true,\"allWorkspaces\":true,\"x\":1200.5,\"y\":-33.25}\n"
        );
        assert_eq!(read_state(&file), Some(with_pos));

        let no_pos = PetFile { desired: PetDesired { pin_mode: PinMode::Desktop, all_workspaces: false, ..ON_TOP }, pos: None };
        write_state(&file, &no_pos).unwrap();
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            "{\"v\":1,\"enabled\":true,\"pinMode\":\"desktop\",\"startWithMainHidden\":false,\"allWorkspaces\":false,\"x\":null,\"y\":null}\n"
        );
        assert_eq!(read_state(&file), Some(no_pos), "allWorkspaces=false 也要原样读回（不然每次启动都会多写一次文件）");

        // 整数位置、缺键按默认（老文件没有 allWorkspaces = 跟随所有桌面）
        fs::write(&file, r#"{"v":1,"enabled":true,"x":10,"y":20}"#).unwrap();
        assert_eq!(read_state(&file), Some(PetFile { desired: PetDesired { pin_mode: PinMode::Hidden, ..ON_TOP }, pos: Some((10.0, 20.0)) }));
        fs::write(&file, r#"{"v":1,"enabled":true,"pinMode":"always_on_top","startWithMainHidden":false,"x":10,"y":20}"#).unwrap();
        assert_eq!(read_state(&file).map(|f| f.desired), Some(ON_TOP), "加 allWorkspaces 之前写的文件");
        // 位置只有一半 / 不是数 → 只当没记住位置
        fs::write(&file, r#"{"v":1,"enabled":true,"pinMode":"desktop","x":10}"#).unwrap();
        assert_eq!(read_state(&file).and_then(|f| f.pos), None);
        fs::write(&file, r#"{"v":1,"enabled":true,"pinMode":"desktop","x":"10","y":20}"#).unwrap();
        assert_eq!(read_state(&file).and_then(|f| f.pos), None);
        // 坏文件 → 无
        for bad in [
            "garbage",
            "[]",
            r#"{"enabled":true}"#,
            r#"{"v":2,"enabled":true}"#,
            r#"{"v":1,"pinMode":"floating"}"#,
            r#"{"v":1,"enabled":"yes"}"#,
            r#"{"v":1,"enabled":true,"allWorkspaces":"yes"}"#,
        ] {
            fs::write(&file, bad).unwrap();
            assert_eq!(read_state(&file), None, "{bad}");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn collection_behavior_follows_all_workspaces() {
        use objc2_app_kit::NSWindowCollectionBehavior as B;
        let base = B::FullScreenAuxiliary | B::IgnoresCycle;
        assert_eq!(pet_collection_behavior(B::Default, true), base | B::CanJoinAllSpaces);
        assert_eq!(pet_collection_behavior(B::Default, false), base);
        // 关掉时要把已有的 CanJoinAllSpaces 摘掉（运行中改成 false 才生效），别的位原样保留
        assert_eq!(pet_collection_behavior(B::CanJoinAllSpaces | B::Managed, false), base | B::Managed);
        assert_eq!(pet_collection_behavior(B::Transient | B::FullScreenAuxiliary, true), base | B::Transient | B::CanJoinAllSpaces);
        // 幂等：重设多少次都一样
        let on = pet_collection_behavior(B::Default, true);
        assert_eq!(pet_collection_behavior(on, true), on);
        assert_eq!(pet_collection_behavior(pet_collection_behavior(on, false), true), on);
    }

    /// 线上实况：WebKit 已经 KVO 过窗口（isa = NSKVONotifying_TaoWindow），tao 0.35.3 的 TaoWindow 形状，探针量到的大小 / 偏移。
    fn tao_facts() -> PanelSwapFacts {
        PanelSwapFacts {
            class: "NSKVONotifying_TaoWindow".into(),
            base: "TaoWindow".into(),
            base_methods: vec!["canBecomeMainWindow".into(), "canBecomeKeyWindow".into(), "sendEvent:".into()],
            base_ivars: vec!["focusable".into()],
            is_window: true,
            is_panel: false,
            size: 520,
            panel_size: 520,
            offset: Some(513),
            panel_offset: Some(513),
        }
    }

    /// observationInfo 的 description：格式照 macOS 26 离屏实测（摘下 WKWebView 之后 / 之前；地址是示例）。
    const LAYER_ONLY: &str = "<NSKeyValueObservationInfo 0x600002d5c3c0> (\n<NSKeyValueObservance 0x6000033a4b40: Observer: 0x600002c45f80, \
Key path: _windowLayerContext, Options: <New: YES, Old: YES, Prior: NO> Context: 0x0, Property: 0x600002d5c330>\n)";
    const WITH_WEBKIT: &str = "<NSKeyValueObservationInfo 0x600002d5c540> (\n\
<NSKeyValueObservance 0x6000033a4b40: Observer: 0x600002c45f80, Key path: _windowLayerContext, Options: <New: YES, Old: YES, Prior: NO> Context: 0x0, Property: 0x600002d5c330>\n\
<NSKeyValueObservance 0x6000033a5c20: Observer: 0x600000c4a0d0, Key path: contentLayoutRect, Options: <New: NO, Old: NO, Prior: NO> Context: 0x1f9c0e3a8, Property: 0x600002d5d1d0>\n\
<NSKeyValueObservance 0x6000033a5c80: Observer: 0x600000c4a0d0, Key path: titlebarAppearsTransparent, Options: <New: NO, Old: NO, Prior: NO> Context: 0x1f9c0e3a8, Property: 0x600002d5d2b0>\n)";

    #[test]
    fn only_window_layer_self_observance_from_description() {
        // 摘下 WKWebView 后只剩 AppKit 自观察：可以换类（换行折成空格也一样）
        assert_eq!(only_window_layer_self_observance(LAYER_ONLY), Ok(1));
        let flat = LAYER_ONLY.split_whitespace().collect::<Vec<_>>().join(" ");
        assert_eq!(only_window_layer_self_observance(&flat), Ok(1));
        // WebKit 的两条还在：不换，原因里点名
        let e = only_window_layer_self_observance(WITH_WEBKIT).unwrap_err();
        assert!(e.contains("contentLayoutRect") && e.contains("titlebarAppearsTransparent") && !e.contains("\"_windowLayerContext\""), "{e}");
        // 别的 key path / 格式认不出 / 一项都没有 / 解析不出 key path：都不换
        let other = LAYER_ONLY.replace("_windowLayerContext", "frame");
        assert!(only_window_layer_self_observance(&other).unwrap_err().contains("frame"));
        let prefixed = LAYER_ONLY.replace("_windowLayerContext", "_windowLayerContextX");
        assert!(only_window_layer_self_observance(&prefixed).is_err());
        assert!(only_window_layer_self_observance("(\n)").unwrap_err().contains("认不出"));
        assert!(only_window_layer_self_observance("<NSKeyValueObservationInfo 0x1> (\n)").unwrap_err().contains("解析不出观察项"));
        let no_key = LAYER_ONLY.replace("Key path: ", "Keypath=");
        assert!(only_window_layer_self_observance(&no_key).unwrap_err().contains("解析不出 key path"));
    }

    #[test]
    fn panel_swap_check_accepts_tao_window_only() {
        assert_eq!(panel_swap_check(&tao_facts()), Ok(()));
        // 没被观察时类就是 TaoWindow；方法少覆写几个、实例更大（尾巴不读不写）也行
        assert_eq!(panel_swap_check(&PanelSwapFacts { class: "TaoWindow".into(), ..tao_facts() }), Ok(()));
        assert_eq!(panel_swap_check(&PanelSwapFacts { base_methods: vec!["sendEvent:".into()], size: 528, ..tao_facts() }), Ok(()));

        let reason = |f: PanelSwapFacts| panel_swap_check(&f).unwrap_err();
        assert!(reason(PanelSwapFacts { is_window: false, ..tao_facts() }).contains("不是 NSWindow"));
        assert!(reason(PanelSwapFacts { is_panel: true, ..tao_facts() }).contains("已经是 NSPanel"));
        // 别的类（tao 改了类名 / 不是 tao 建的窗口）不换
        let other = PanelSwapFacts { class: "NSWindow".into(), base: "NSWindow".into(), ..tao_facts() };
        assert!(reason(other).contains("不是 tao 的 TaoWindow"));
        assert!(reason(PanelSwapFacts { class: "Foo_TaoWindow".into(), ..tao_facts() }).contains("KVO 子类"));
        // TaoWindow 形状变了（tao 升级）：多 / 少实例变量、多覆写方法都不换
        assert!(reason(PanelSwapFacts { base_ivars: vec![], ..tao_facts() }).contains("实例变量"));
        assert!(reason(PanelSwapFacts { base_ivars: vec!["focusable".into(), "progress".into()], ..tao_facts() })
            .contains("实例变量"));
        let mut methods = tao_facts().base_methods;
        methods.push("keyDown:".into());
        let extra = reason(PanelSwapFacts { base_methods: methods, ..tao_facts() });
        assert!(extra.contains("keyDown:") && !extra.contains("sendEvent:"), "{extra}");
        // 内存布局：实例不够大、focusable 偏移不同 / 查不到都不换
        assert!(reason(PanelSwapFacts { size: 512, ..tao_facts() }).contains("实例大小不够"));
        assert!(reason(PanelSwapFacts { offset: Some(514), ..tao_facts() }).contains("偏移对不上"));
        assert!(reason(PanelSwapFacts { offset: None, ..tao_facts() }).contains("偏移对不上"));
        assert!(reason(PanelSwapFacts { panel_offset: None, ..tao_facts() }).contains("偏移对不上"));
    }

    #[test]
    fn saved_position_needs_200x160_on_one_work_area() {
        let works = [rect(0.0, 25.0, 1440.0, 875.0), rect(1440.0, 0.0, 1920.0, 1055.0)];
        let size = BASE_SIZE;
        assert!(position_usable((900.0, 150.0), size, &works));
        // 右边只露出 200 宽 → 刚好算数；199 → 不算
        assert!(position_usable((1440.0 + 1920.0 - 200.0, 100.0), size, &works));
        assert!(!position_usable((1440.0 + 1920.0 - 199.0, 100.0), size, &works));
        // 下边只露出 160 高 → 算数；159 → 不算（主屏工作区底边 900）
        assert!(position_usable((100.0, 900.0 - 160.0), size, &works));
        assert!(!position_usable((100.0, 900.0 - 159.0), size, &works));
        // 菜单栏上面（工作区外）
        assert!(!position_usable((100.0, -700.0 + 25.0 + 100.0), size, &works));
        // 跨两块屏、每块都不到 200 宽：不算（不把两块屏的零头加起来）
        assert!(!position_usable((1440.0 - 150.0, 100.0), (300.0, 700.0), &works));
        // 拔掉显示器后远在天边
        assert!(!position_usable((5000.0, 100.0), size, &works));
        assert!(!position_usable((0.0, 0.0), size, &[]));
    }

    #[test]
    fn default_position_bottom_right() {
        let wa = rect(0.0, 25.0, 1440.0, 875.0);
        assert_eq!(default_position(wa, BASE_SIZE), (1440.0 - 24.0 - 420.0, 900.0 - 24.0 - 700.0));
        // 工作区放不下：贴左 / 贴上
        let small = rect(100.0, 50.0, 400.0, 600.0);
        assert_eq!(default_position(small, BASE_SIZE), (100.0, 50.0));
    }

    #[test]
    fn set_size_geometry() {
        let work = rect(0.0, 25.0, 1440.0, 875.0);
        let span = (0.0, 1440.0);
        let cur = rect(900.0, 150.0, 420.0, 700.0); // 底边 850、中心 1110
        // 底边与水平中心不动
        let r = fit_window(cur, 588.0, 600.0, Anchor::BottomCenter, work, span);
        assert_eq!(r, rect(1110.0 - 294.0, 850.0 - 600.0, 588.0, 600.0));
        // 高度不超过工作区高 − 8，再钳回屏内（贴工作区顶）
        let r = fit_window(cur, 588.0, 980.0, Anchor::BottomCenter, work, span);
        assert_eq!(r.h, 875.0 - 8.0);
        assert_eq!(r.y, 25.0);
        assert_eq!(r.x, 1110.0 - 294.0);
        // 横向出了右边 → 拉回
        let edge = rect(1100.0, 150.0, 420.0, 700.0);
        let r = fit_window(edge, 588.0, 700.0, Anchor::BottomCenter, work, span);
        assert_eq!(r.x, 1440.0 - 588.0);
        // 横向只按全部显示器的水平并集钳：跨到右边副屏不算出界
        let r = fit_window(edge, 588.0, 700.0, Anchor::BottomCenter, work, (0.0, 3360.0));
        assert_eq!(r.x, 1100.0 + 210.0 - 294.0);
        // 第一次定尺寸：恢复的位置保持左上角（不然每次重启往左上漂）
        let restored = rect(300.0, 100.0, 420.0, 700.0);
        let r = fit_window(restored, 588.0, 700.0, Anchor::TopLeft, work, span);
        assert_eq!((r.x, r.y), (300.0, 100.0));
        // 第一次定尺寸：默认位置按新尺寸重算右下角
        let r = fit_window(cur, 588.0, 700.0, Anchor::Corner, work, span);
        assert_eq!((r.x, r.y), (1440.0 - 24.0 - 588.0, 900.0 - 24.0 - 700.0));
        // 锚的选择
        assert_eq!(anchor_for(false, true), Anchor::TopLeft);
        assert_eq!(anchor_for(false, false), Anchor::Corner);
        assert_eq!(anchor_for(true, true), Anchor::BottomCenter);
        assert_eq!(anchor_for(true, false), Anchor::BottomCenter);
    }

    #[test]
    fn clamp_helpers() {
        assert_eq!(clamp_start(-10.0, 100.0, 0.0, 500.0), 0.0);
        assert_eq!(clamp_start(450.0, 100.0, 0.0, 500.0), 400.0);
        assert_eq!(clamp_start(200.0, 100.0, 0.0, 500.0), 200.0);
        assert_eq!(clamp_start(200.0, 600.0, 0.0, 500.0), 0.0, "放不下贴 lo");
    }

    #[test]
    fn monitor_picking() {
        let m = |x: f64, w: f64| MonitorGeom { bounds: rect(x, 0.0, w, 900.0), work: rect(x, 25.0, w, 875.0) };
        let mons = [m(0.0, 1440.0), m(1440.0, 1920.0), m(-1280.0, 1280.0)];
        assert_eq!(pick_monitor((100.0, 100.0), &mons), Some(0));
        assert_eq!(pick_monitor((2000.0, 100.0), &mons), Some(1));
        assert_eq!(pick_monitor((-10.0, 100.0), &mons), Some(2));
        // 窗口中心跑到所有屏外面：取最近的一块
        assert_eq!(pick_monitor((4000.0, 100.0), &mons), Some(1));
        assert_eq!(pick_monitor((100.0, 2000.0), &mons), Some(0));
        assert_eq!(pick_monitor((0.0, 0.0), &[]), None);
        assert_eq!(virtual_span(&mons), Some((-1280.0, 3360.0)));
        assert_eq!(virtual_span(&[]), None);
    }

    #[test]
    fn menu_ids() {
        assert_eq!(menu_id("toggle-main"), "pet:toggle-main");
        assert_eq!(strip_menu_id("pet:toggle-conversation"), Some("toggle-conversation"));
        assert_eq!(strip_menu_id(&menu_id("role:hijiki")), Some("role:hijiki"));
        assert_eq!(strip_menu_id("pet:pin:always_on_top"), Some("pin:always_on_top"));
        assert_eq!(strip_menu_id("pet:scale:140"), Some("scale:140"));
        // 菜单栏自己的 id 不受影响
        for id in ["about", "reload", "open-logs", MENU_SHOW_PET, MENU_HIDE_PET, MENU_HIDE_MAIN, "pet:", "pets:quit"] {
            assert_eq!(strip_menu_id(id), None, "{id}");
        }
    }

    #[test]
    fn scale_steps() {
        assert_eq!(nearest_scale(140.0), 140);
        assert_eq!(nearest_scale(70.0), 70);
        assert_eq!(nearest_scale(50.0), 70);
        assert_eq!(nearest_scale(300.0), 200);
        assert_eq!(nearest_scale(110.0), 100);
        assert_eq!(nearest_scale(125.0), 140);
        assert_eq!(nearest_scale(170.0), 140, "等距取小的一档");
        assert_eq!(nearest_scale(85.0), 70, "等距取小的一档");
        assert_eq!(nearest_scale(f64::NAN), 100);
    }

    #[test]
    fn reconcile_plan() {
        // 启动中还没报 pet 行：不动（主窗口可能按 pet-state.json 先藏着）
        assert_eq!(plan(None, false).action, Action::Keep);
        assert!(!plan(None, false).pet_off);
        // 就绪了还没报 = 插件缺席：不建 / 关掉，主窗口必须可见
        assert_eq!(plan(None, true).action, Action::Destroy);
        assert!(plan(None, true).pet_off);
        // enabled=false：关掉
        assert_eq!(plan(Some(OFF), true).action, Action::Destroy);
        assert!(plan(Some(PetDesired { enabled: false, ..ON_TOP }), false).pet_off);
        // pinMode=hidden：只隐藏，主窗口必须可见（就没就绪都一样）
        let hidden = PetDesired { pin_mode: PinMode::Hidden, ..ON_TOP };
        assert_eq!(plan(Some(hidden), true).action, Action::Hide);
        assert!(plan(Some(hidden), true).pet_off);
        assert!(plan(Some(hidden), false).pet_off);
        // 就绪 + 想显示
        assert_eq!(plan(Some(ON_TOP), true).action, Action::Show { on_top: true });
        assert_eq!(plan(Some(PetDesired { pin_mode: PinMode::Desktop, ..ON_TOP }), true).action, Action::Show { on_top: false });
        // 想显示但本机服务没就绪（重启中 / 崩了）：先藏起来，但不因此强行显示主窗口（错误态自己会显示）
        assert_eq!(plan(Some(ON_TOP), false).action, Action::Hide);
        assert!(!plan(Some(ON_TOP), false).pet_off);
    }

    #[test]
    fn routes_stay_on_sidecar_origin() {
        let base = Url::parse("http://127.0.0.1:46330/").unwrap();
        assert_eq!(route_url(&base, "chat").unwrap().as_str(), "http://127.0.0.1:46330/chat");
        assert_eq!(route_url(&base, "settings?g=pet").unwrap().as_str(), "http://127.0.0.1:46330/settings?g=pet");
        assert_eq!(route_url(&base, "/chat").unwrap().as_str(), "http://127.0.0.1:46330/chat");
        assert_eq!(route_url(&base, "//evil.example/x").unwrap().as_str(), "http://127.0.0.1:46330/evil.example/x");
        assert!(route_url(&base, "http://evil.example/").is_err());
        assert!(route_url(&base, "https://127.0.0.1:46330/chat").is_err(), "换协议也不行");
        assert!(route_url(&base, "javascript:alert(1)").is_err());
        assert!(route_url(&base, "file:///etc/passwd").is_err());
    }

    #[test]
    fn page_scripts_are_contract_verbatim() {
        assert_eq!(LAYOUT_JS, "window.__cpmPet && window.__cpmPet.onLayout()");
        assert_eq!(cursor_js(812.5, 400.0, 600.0, -0.0), "window.__cpmPet && window.__cpmPet.onCursor(812.5, 400, 600, 0)");
        assert_eq!(cursor_js(1.234, 2.0049, 3.0, 4.0), "window.__cpmPet && window.__cpmPet.onCursor(1.23, 2, 3, 4)");
        assert_eq!(command_js("role:hijiki"), r#"window.__cpmPet && window.__cpmPet.onCommand("role:hijiki")"#);
        assert_eq!(command_js("role:a\"b"), r#"window.__cpmPet && window.__cpmPet.onCommand("role:a\"b")"#);
        let put = config_put_js(PinMode::Hidden);
        assert!(put.starts_with("fetch('/api/v1/config/pet',{method:'PUT',headers:{'content-type':'application/json'},"), "{put}");
        assert!(put.contains("body:JSON.stringify({values:{pinMode:'hidden'}})"), "{put}");
        assert!(config_put_js(PinMode::AlwaysOnTop).contains("{values:{pinMode:'always_on_top'}}"));
        assert_eq!(js_num(f64::INFINITY), "0");
        assert_eq!(js_num(-12.346), "-12.35");
        assert_eq!(js_num(1e-9), "0");
    }

    #[test]
    fn layout_serializes_camel_case() {
        let l = PetLayout {
            x: 1.0,
            y: 2.0,
            width: 420.0,
            height: 700.0,
            work_area_x: 0.0,
            work_area_y: 25.0,
            work_area_w: 1440.0,
            work_area_h: 875.0,
            virtual_min_x: -1280.0,
            virtual_max_right: 3360.0,
            scale: 2.0,
        };
        assert_eq!(
            serde_json::to_string(&l).unwrap(),
            r#"{"x":1.0,"y":2.0,"width":420.0,"height":700.0,"workAreaX":0.0,"workAreaY":25.0,"workAreaW":1440.0,"workAreaH":875.0,"virtualMinX":-1280.0,"virtualMaxRight":3360.0,"scale":2.0}"#
        );
        assert_eq!(serde_json::to_string(&PetPoint { x: 3.5, y: 4.0 }).unwrap(), r#"{"x":3.5,"y":4.0}"#);
        let roles: Vec<PetRole> = serde_json::from_str(r#"[{"id":"hijiki","name":"Hijiki"},{"id":"orb"}]"#).unwrap();
        assert_eq!((roles[0].id.as_str(), roles[0].name.as_str()), ("hijiki", "Hijiki"));
        assert_eq!((roles[1].id.as_str(), roles[1].name.as_str()), ("orb", ""));
    }

    #[test]
    fn rect_basics() {
        let r = rect(10.0, 20.0, 100.0, 50.0);
        assert!(r.contains((10.0, 20.0)));
        assert!(r.contains((109.9, 69.9)));
        assert!(!r.contains((110.0, 30.0)), "右边开区间");
        assert!(!r.contains((50.0, 70.0)), "下边开区间");
        assert_eq!(r.center(), (60.0, 45.0));
        assert_eq!(r.overlap(&rect(60.0, 0.0, 100.0, 40.0)), (50.0, 20.0));
        assert_eq!(r.overlap(&rect(500.0, 0.0, 10.0, 10.0)), (0.0, 0.0));
        assert_eq!(r.distance((60.0, 45.0)), 0.0);
        assert_eq!(r.distance((113.0, 74.0)), 5.0);
    }
}
