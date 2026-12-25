//! CPM-o Desktop 桌面壳（Tauri 2）。
//!
//! 壳只做五件事：
//!   1. 开主窗口，先显示本地启动页（desktop/splash/index.html）；
//!   2. 拉起内置 Node sidecar：`<MacOS>/cpm-node <Resources>/app/packages/admin-server/dist/desktop.js --watch-stdin`
//!      （Linux / Windows：`<根>/cpm-node[.exe] <根>/resources/app/…/desktop.js`，根 = 壳可执行文件所在目录；
//!      拉起前先查这两个文件在不在：缺了 = 安装包不完整，多半是误开了 target/ 下的构建中间产物，
//!      错误态只给「打开下载页」「打开日志」，不给「重试」；连续失败的「重试/重启」有退避）；
//!   3. 把 sidecar 的 stdout/stderr 逐行写进 `${CPMO_HOME:-~/.cpm-harness}/logs/desktop.log`，
//!      同时扫描 stdout 行首的握手行：
//!      `[cpm-harness:appearance] {"theme":"glass","appearance":"dark"}` → 加 / 撤原生窗口材质、窗口明暗、原生玻璃开关
//!      （ready 之前先来一行，之后变化才来）
//!      `[cpm-harness:pet] {"enabled":true,"pinMode":"always_on_top","startWithMainHidden":false,"allWorkspaces":true}`
//!      → 建 / 显示 / 隐藏 / 关闭桌宠窗口（ready 之前先来一行，之后变化才来）
//!      `[cpm-harness:progress] <一行中文进度>`         → 启动页状态行显示（可选：sidecar 启动过程中的阶段进度，
//!      随时可来、非握手必需；Windows 冷启动实测 12–76 秒，别让用户对着扫动条猜卡没卡）
//!      `[cpm-harness:ready] http://127.0.0.1:<port>/` → 主窗口导航过去
//!      `[cpm-harness:fatal] <一行中文原因>`           → 启动页显示错误
//!   4. 管 sidecar 的生命周期：关窗口 = 退出 App（先关 stdin，最多等 5 秒，再杀进程组；Windows 杀 Job，见 src/proc_tree.rs）；
//!      桌宠可见时关主窗口 = 只隐藏主窗口；
//!   5. 桌宠窗口（label pet，地址 <base>/pet）：透明置顶、不抢焦点、光标流 + 鼠标穿透、页面命令 pet_*、原生右键菜单，
//!      pet-state.json 记位置与「启动时隐藏主面板」（失败 / 超时一律把主窗口显示出来）。
//!
//! 外观（液态玻璃）的原生层在 src/appearance.rs：材质视图、窗口透明化与明暗、overlay 标题栏、原生玻璃开关、
//! 页面状态 window.__CPM_SHELL_APPEARANCE__、shell-state.json（启动即生效）、系统「减少透明度」。
//! 桌宠的壳侧在 src/pet.rs（契约 docs/desktop-pet.md §3–§5）。
//!
//! 业务逻辑一行都不在这里——界面和 API 全在 sidecar 的本机 HTTP 服务里，
//! 浏览器直接打开那个地址就是一模一样的界面。契约改动必须同步
//! packages/admin-server/src/desktop.ts 与 desktop/README.md「与 sidecar 的契约」。
//!
//! 开发调试可用环境变量覆盖路径：CPM_DESKTOP_NODE（node 可执行文件）、
//! CPM_DESKTOP_PAYLOAD（payload 根目录）、CPM_DESKTOP_ENTRY（入口脚本，默认 payload 下的 desktop.js）。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::{HashMap, VecDeque};
use std::env;
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
#[cfg(unix)]
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::utils::config::BackgroundThrottlingPolicy;
use tauri::webview::{DownloadEvent, NewWindowResponse, PageLoadEvent, PageLoadPayload};
use tauri::{AppHandle, Manager, RunEvent, Url, Webview, WebviewWindow, WebviewWindowBuilder, WindowEvent, Wry};

mod appearance;
mod instance;
mod menu_i18n;
mod overlay;
mod pet;
mod proc_tree;
#[cfg(all(debug_assertions, target_os = "macos"))]
mod selftest;

use appearance::{Appearance, Theme};

/// 握手行前缀。改这里必须同步改 packages/admin-server/src/desktop.ts。
const READY_PREFIX: &str = "[cpm-harness:ready] ";
const FATAL_PREFIX: &str = "[cpm-harness:fatal] ";
/// 启动阶段进度行前缀（后接一行中文，显示在启动页状态行）。同上必须同步 desktop.ts。
const PROGRESS_PREFIX: &str = "[cpm-harness:progress] ";
/// ready 之前最多等多久。超时只切错误态、不杀进程：万一它晚几秒就绪，照样导航过去。
/// Windows 11 实测冷启动 12–76 秒（首次解压模型 / 杀毒软件扫描内置 Node 都会拖慢），60 秒会把还在正常启动的
/// 服务误判成失败——错误页闪一下、随后晚到的 ready 又把窗口导航走。放宽到 180 秒。
const READY_TIMEOUT: Duration = Duration::from_secs(180);
/// 退出/重启时关掉 stdin 后，等 sidecar 自己退出的最长时间，过了就杀进程组。
const STOP_GRACE: Duration = Duration::from_secs(5);
/// desktop.log 超过这个大小就轮转成 desktop.log.1（只留一份旧的）。
const LOG_ROTATE_BYTES: u64 = 10 * 1024 * 1024;
/// 启动失败时贴在启动页上的尾部输出行数。
const TAIL_LINES: usize = 20;
/// 主窗口 label（tauri.conf.json 里 create=false，由 setup 按配置创建，好挂上各种回调）。
const MAIN: &str = "main";
/// 本地启动页地址（macOS / Linux 上 Tauri 2 用 tauri://localhost 自定义协议提供 frontendDist）。
#[cfg(not(windows))]
const SPLASH_URL: &str = "tauri://localhost/index.html";
/// Windows：WebView2 不能把自定义协议当页面地址，wry 换成 http://tauri.localhost（Tauri 的 tauri_protocol_url 同口径）。
#[cfg(windows)]
const SPLASH_URL: &str = "http://tauri.localhost/index.html";
/// 「安装包不完整」错误态里「打开下载页」的地址（产品首页）。
/// **代码里不内置地址**：构建时用环境变量 `CPM_HOMEPAGE_URL` 注入（`option_env!` 在编译期读，
/// 与 .deb 的 Homepage、Windows 安装器的 URLInfoAbout、关于页的产品首页同一个值，见 desktop/scripts/build.sh）。
/// 没注入 = 空串 = 没有下载页：启动页不显示「打开下载页」按钮（见 open_download / failure_js）。
const DOWNLOAD_PAGE: &str = match option_env!("CPM_HOMEPAGE_URL") {
    Some(url) => url,
    None => "",
};
/// 连续失败到第几次开始退避：前两次随点随试，第 3 次起按钮先禁用一段时间，并提示去看日志。
const BACKOFF_FROM: u32 = 3;
/// 退避时长：第 3 次 5 秒，之后每次翻倍，封顶 60 秒（别让用户对着同一个错误无限点「重试」）。
const BACKOFF_BASE: Duration = Duration::from_secs(5);
const BACKOFF_MAX: Duration = Duration::from_secs(60);

// ─── 路径 ────────────────────────────────────────────────────────────

#[derive(Clone, Debug)]
struct Paths {
    /// 内置 Node：macOS `<.app>/Contents/MacOS/cpm-node`；Linux `<根>/cpm-node`；Windows `<根>\cpm-node.exe`
    node: PathBuf,
    /// payload 根：macOS `<.app>/Contents/Resources/app`；Linux / Windows `<根>/resources/app`
    payload: PathBuf,
    /// 入口脚本：`<payload>/packages/admin-server/dist/desktop.js`
    entry: PathBuf,
    /// 传给 sidecar 的 CPM_DESKTOP_APP：macOS = 当前 .app 的绝对路径（直接跑裸二进制调试时为 None，此时不传）；
    /// Linux / Windows = 安装根（壳可执行文件所在目录；sidecar 只在 macOS 上拿它做自动安装，其它平台只展示）
    app_bundle: Option<PathBuf>,
    /// 数据目录：`${CPMO_HOME:-${CPM_HARNESS_HOME:-~/.cpm-harness}}`（Windows 的 ~ 是 %USERPROFILE%）
    home: PathBuf,
    /// `<home>/logs/desktop.log`
    log: PathBuf,
}

fn env_path(key: &str) -> Option<PathBuf> {
    env::var_os(key).filter(|v| !v.is_empty()).map(PathBuf::from)
}

#[cfg(not(windows))]
fn absolute(p: PathBuf) -> PathBuf {
    p.canonicalize().unwrap_or(p)
}

/// Windows 的 canonicalize 返回 `\\?\C:\…` 这种逐字路径：传给 node（入口脚本、CPM_DESKTOP_RESOURCES、cwd）后，
/// path.join / cmd.exe / 部分原生模块都不认，换回普通的 `C:\…`（UNC 换回 `\\server\share`）；不是这两种前缀的原样留着。
#[cfg(windows)]
fn absolute(p: PathBuf) -> PathBuf {
    match p.canonicalize() {
        Ok(c) => strip_verbatim(c),
        Err(_) => p,
    }
}

#[cfg(any(windows, test))]
fn strip_verbatim(p: PathBuf) -> PathBuf {
    let Some(s) = p.to_str() else { return p };
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    match s.strip_prefix(r"\\?\") {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => PathBuf::from(rest),
        _ => p,
    }
}

/// 安装布局里内置 Node、payload 的默认位置，以及 CPM_DESKTOP_APP（见 Paths 各字段）。
#[cfg(target_os = "macos")]
fn bundled_layout(exe: &Path) -> (PathBuf, PathBuf, Option<PathBuf>) {
    let macos = exe.parent().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("."));
    let contents = macos.parent().map(Path::to_path_buf).unwrap_or_else(|| macos.clone());
    let app_bundle = contents
        .parent()
        .filter(|_| contents.file_name().is_some_and(|n| n == "Contents"))
        .filter(|p| p.extension().is_some_and(|e| e == "app"))
        .map(Path::to_path_buf);
    (macos.join("cpm-node"), contents.join("Resources").join("app"), app_bundle)
}

/// Linux / Windows：`<根>/cpm-harness[.exe]`、`<根>/cpm-node[.exe]`、`<根>/resources/app/`，根 = 壳可执行文件所在目录。
/// exe 已经解开软链（`absolute`）：.deb 的 `/usr/bin/cpmo-desktop → /opt/cpmo-desktop/cpm-harness` 拉起时根是 /opt/cpmo-desktop。
#[cfg(not(target_os = "macos"))]
fn bundled_layout(exe: &Path) -> (PathBuf, PathBuf, Option<PathBuf>) {
    let root = exe.parent().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("."));
    let node = root.join(if cfg!(windows) { "cpm-node.exe" } else { "cpm-node" });
    (node, root.join("resources").join("app"), Some(root))
}

/// 用户主目录（数据目录 `~/.cpm-harness` 的 ~）。
#[cfg(not(windows))]
fn user_home() -> PathBuf {
    env_path("HOME").unwrap_or_else(|| PathBuf::from("/tmp"))
}

/// Windows：先 USERPROFILE 再 HOME——与 sidecar 的 os.homedir() 同口径（libuv 在 Windows 上只看 USERPROFILE），
/// 否则从 Git Bash 之类设了 HOME=/c/Users/x 的环境拉起时，壳的日志和 sidecar 的数据会落到两个地方。
#[cfg(windows)]
fn user_home() -> PathBuf {
    env_path("USERPROFILE").or_else(|| env_path("HOME")).unwrap_or_else(env::temp_dir)
}

impl Paths {
    fn resolve() -> Paths {
        let exe = env::current_exe()
            .map(absolute)
            .unwrap_or_else(|_| PathBuf::from("cpm-harness"));
        let (bundled_node, bundled_payload, app_bundle) = bundled_layout(&exe);
        let node = absolute(env_path("CPM_DESKTOP_NODE").unwrap_or(bundled_node));
        let payload = absolute(env_path("CPM_DESKTOP_PAYLOAD").unwrap_or(bundled_payload));
        let entry = absolute(env_path("CPM_DESKTOP_ENTRY").unwrap_or_else(|| {
            payload.join("packages").join("admin-server").join("dist").join("desktop.js")
        }));
        // 数据目录的环境变量随产品更名改叫 CPMO_HOME；旧名 CPM_HARNESS_HOME 继续识别，
        // 因为外部脚本（各类集成方、沙盒组件 hooks、用户自己的 wrapper）仍在设它。
        // 注意：目录名本身仍是 `.cpm-harness`，用户数据不迁移。
        let home = env_path("CPMO_HOME")
            .or_else(|| env_path("CPM_HARNESS_HOME"))
            .unwrap_or_else(|| user_home().join(".cpm-harness"));
        let log = home.join("logs").join("desktop.log");
        Paths { node, payload, entry, app_bundle, home, log }
    }
}

/// GUI 进程从 Finder 启动时 PATH 只有 /usr/bin:/bin:/usr/sbin:/sbin。
/// sidecar 里的 MCP/动态工具常用 npx、python3、brew 装的命令，这里把常见目录补到末尾
/// （补在末尾：系统自带的同名命令仍然优先；已有的不重复加）。Linux 同一套（不存在的目录不加）。
#[cfg(not(windows))]
fn augmented_path() -> OsString {
    let current = env::var_os("PATH").unwrap_or_else(|| OsString::from("/usr/bin:/bin:/usr/sbin:/sbin"));
    let mut parts: Vec<PathBuf> = env::split_paths(&current).collect();
    for extra in ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin"] {
        let p = PathBuf::from(extra);
        if p.is_dir() && !parts.contains(&p) {
            parts.push(p);
        }
    }
    env::join_paths(parts).unwrap_or(current)
}

/// Windows：GUI 进程继承注册表里的完整 PATH，没有「PATH 很短」的问题，原样传（与 sidecar 的 EXTRA_PATH_DIRS.win32 一致）。
#[cfg(windows)]
fn augmented_path() -> OsString {
    env::var_os("PATH").unwrap_or_default()
}

// ─── 日志 ────────────────────────────────────────────────────────────

struct Log {
    path: PathBuf,
    file: Mutex<Option<(File, u64)>>,
}

impl Log {
    fn new(path: PathBuf) -> Log {
        Log { path, file: Mutex::new(None) }
    }

    /// 追加一行：`<本地时间> [<来源>] <内容>`。来源：out/err = sidecar 的 stdout/stderr，shell = 壳自己。
    fn write(&self, tag: &str, line: &str) {
        let text = format!("{} [{}] {}\n", timestamp(), tag, line);
        eprint!("{text}");
        let mut g = lock(&self.file);
        if g.is_none() {
            *g = self.open();
        }
        let rotate = match g.as_mut() {
            Some((f, size)) => {
                if f.write_all(text.as_bytes()).is_ok() {
                    *size += text.len() as u64;
                }
                *size >= LOG_ROTATE_BYTES
            }
            None => false,
        };
        if rotate {
            *g = None;
            let mut old = self.path.clone().into_os_string();
            old.push(".1");
            let _ = fs::rename(&self.path, PathBuf::from(old));
            *g = self.open();
        }
    }

    fn open(&self) -> Option<(File, u64)> {
        if let Some(dir) = self.path.parent() {
            let _ = fs::create_dir_all(dir);
        }
        let f = OpenOptions::new().create(true).append(true).open(&self.path).ok()?;
        let size = f.metadata().map(|m| m.len()).unwrap_or(0);
        Some((f, size))
    }
}

/// 本地时间 `2026-09-28T20:31:05.123+08:00`（不为一个时间戳引 chrono，直接用 localtime_r）。
#[cfg(unix)]
fn timestamp() -> String {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = now.as_secs() as libc::time_t;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    unsafe { libc::localtime_r(&secs, &mut tm) };
    let off = tm.tm_gmtoff / 60;
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}{}{:02}:{:02}",
        tm.tm_year + 1900,
        tm.tm_mon + 1,
        tm.tm_mday,
        tm.tm_hour,
        tm.tm_min,
        tm.tm_sec,
        now.subsec_millis(),
        if off < 0 { '-' } else { '+' },
        off.abs() / 60,
        off.abs() % 60
    )
}

/// 非 Unix（Windows）：UTC `2026-09-28T12:31:05.123Z`（没有 localtime_r / tm_gmtoff，不为此引依赖）。
#[cfg(not(unix))]
fn timestamp() -> String {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = now.as_secs() as i64;
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Howard Hinnant 的 civil_from_days
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60,
        now.subsec_millis()
    )
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

// ─── sidecar 状态机 ──────────────────────────────────────────────────

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Phase {
    /// 已拉起，等 ready 握手
    Starting,
    /// 已就绪，主窗口在 sidecar 的界面上
    Ready,
    /// 启动失败 / 超时 / 就绪后异常退出，启动页在错误态
    Failed,
    /// 壳正在退出，之后的一切事件都忽略
    Stopping,
}

/// 错误态的种类：决定启动页的标题和按钮（启动页 `window.cpmFail(…, kind)` 的最后一个参数）。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum FailKind {
    /// .app 缺内置运行时 / 本机服务入口：多半打开的是构建中间产物（target/ 下只有壳的那个 .app），
    /// 重试不会让缺的文件出现 → 只给「打开下载页」「打开日志」，不给「重试」
    Incomplete,
    /// 没起来：启动失败 / fatal 行 / 就绪超时 →「重试」
    Start,
    /// 就绪后异常退出 →「重启」
    Crash,
}

impl FailKind {
    fn as_str(self) -> &'static str {
        match self {
            FailKind::Incomplete => "incomplete",
            FailKind::Start => "start",
            FailKind::Crash => "crash",
        }
    }
}

#[derive(Clone, Debug)]
struct Failure {
    message: String,
    kind: FailKind,
}

/// 连续第 `failures` 次失败后，「重试/重启」要等多久才能再点（前 BACKOFF_FROM-1 次不等）。
fn backoff_for(failures: u32) -> Option<Duration> {
    if failures < BACKOFF_FROM {
        return None;
    }
    let doubled = BACKOFF_BASE.saturating_mul(1u32 << (failures - BACKOFF_FROM).min(8));
    Some(doubled.min(BACKOFF_MAX))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Stream {
    Out,
    Err,
}

struct Inner {
    /// 每次（重新）拉起 +1；各后台线程只处理自己那一代的事件，旧一代的迟到事件一律丢弃
    generation: u64,
    phase: Phase,
    child: Option<Child>,
    /// 壳持有、从不写入；drop 即关闭 → sidecar 读到 EOF 自行退出
    stdin: Option<ChildStdin>,
    base_url: Option<Url>,
    fatal: Option<String>,
    failure: Option<Failure>,
    tail: VecDeque<String>,
    started_at: Instant,
    /// 连续失败次数（就绪即清零）：用来给「重试/重启」加退避、第 3 次起提示去看日志
    failures: u32,
    /// 最近一次计入 failures 的那一代：同一代的 fatal 行 + 随后的退出只算一次失败
    failed_gen: u64,
    /// 退避截止时刻：之前点「重试/重启」一律忽略
    retry_not_before: Option<Instant>,
}

impl Inner {
    /// 切到错误态。安装包不完整不计次（它没有「重试」可点）；同一代只计一次失败。
    fn set_failed(&mut self, gen: u64, failure: Failure) {
        self.phase = Phase::Failed;
        if failure.kind != FailKind::Incomplete && self.failed_gen != gen {
            self.failed_gen = gen;
            self.failures += 1;
            self.retry_not_before = backoff_for(self.failures).map(|d| Instant::now() + d);
        }
        self.failure = Some(failure);
    }
}

struct Shell {
    paths: Paths,
    log: Log,
    inner: Mutex<Inner>,
    /// 外观（液态玻璃）：期望风格 / 已生效的原生材质 / 发给页面的状态（src/appearance.rs）
    appearance: Appearance,
    /// 桌宠：sidecar 报的期望 / pet-state.json / 桌宠窗口运行时状态（src/pet.rs）
    pet: pet::Pet,
    /// 指令操作覆盖层窗口（src/overlay.rs）：每个显示器一扇透明点击穿透窗口
    overlay: overlay::Overlay,
    /// 下载开始时记下目标路径（macOS 上「下载完成」事件拿不到路径）
    downloads: Mutex<HashMap<String, PathBuf>>,
    quitting: AtomicBool,
    /// 原生菜单语言（src/menu_i18n.rs）：启动按系统语言定缺省，主窗口页面加载后报来界面语言
    /// （desktop_report_locale）覆盖并重建菜单栏；桌宠右键菜单也读它。
    menu_lang: Mutex<menu_i18n::Lang>,
}

type ShellState = Arc<Shell>;

impl Shell {
    fn new(paths: Paths) -> Shell {
        let log = Log::new(paths.log.clone());
        let appearance = Appearance::new(&paths.home);
        let pet = pet::Pet::new(&paths.home);
        let overlay = overlay::Overlay::new();
        Shell {
            paths,
            log,
            appearance,
            pet,
            overlay,
            inner: Mutex::new(Inner {
                generation: 1,
                phase: Phase::Starting,
                child: None,
                stdin: None,
                base_url: None,
                fatal: None,
                failure: None,
                tail: VecDeque::new(),
                started_at: Instant::now(),
                failures: 0,
                failed_gen: 0,
                retry_not_before: None,
            }),
            downloads: Mutex::new(HashMap::new()),
            quitting: AtomicBool::new(false),
            menu_lang: Mutex::new(menu_i18n::detect_os_lang()),
        }
    }

    fn note(&self, line: &str) {
        self.log.write("shell", line);
    }

    /// 当前菜单语言（zh / en）。
    fn menu_lang(&self) -> menu_i18n::Lang {
        *lock(&self.menu_lang)
    }

    /// 换菜单语言；没变返回 false（调用方据此决定要不要重建菜单栏）。
    fn set_menu_lang(&self, lang: menu_i18n::Lang) -> bool {
        let mut slot = lock(&self.menu_lang);
        if *slot == lang {
            return false;
        }
        *slot = lang;
        true
    }

    /// 拉起第 `gen` 代 sidecar。失败时直接切错误态。
    fn start(self: &Arc<Self>, app: &AppHandle, gen: u64) {
        let p = &self.paths;
        self.note(&format!(
            "拉起本机服务（第 {gen} 次）：{} {} --watch-stdin",
            p.node.display(),
            p.entry.display()
        ));
        // 包完整性：内置 Node 与本机服务入口缺一个就不拉起。`tauri build` 在 target/ 下产出的是只有壳的中间产物
        // （没有 MacOS/cpm-node、没有 Resources/app），被 Spotlight 收录后用户会误开它——这种情况重试毫无意义。
        let missing: Vec<&PathBuf> = [&p.node, &p.entry].into_iter().filter(|f| !f.is_file()).collect();
        if !missing.is_empty() {
            return self.fail_incomplete(app, gen, &missing);
        }
        if let Err(e) = fs::create_dir_all(&p.home) {
            return self.fail_start(app, gen, format!("无法创建数据目录 {}：{e}", p.home.display()));
        }

        let mut cmd = Command::new(&p.node);
        cmd.arg(&p.entry)
            .arg("--watch-stdin")
            // cwd 放在数据目录：payload 在 .app 里是只读且带签名的，任何按 cwd 落盘的东西都不能进去
            .current_dir(&p.home)
            .env("CPM_DESKTOP", "1")
            .env("CPM_DESKTOP_SHELL_PID", std::process::id().to_string())
            .env("CPM_DESKTOP_RESOURCES", &p.payload)
            // 壳能力（契约 v1）：sidecar 的 GET /api/v1/app/info 原样回传给页面
            .env(appearance::FEATURES_ENV, self.appearance.features())
            .env("PATH", augmented_path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // 独立进程组：强杀时连 sidecar 拉起的子进程一起带走，不留孤儿
        #[cfg(unix)]
        cmd.process_group(0);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt as _;
            const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW);
        }
        if let Some(app_path) = &p.app_bundle {
            cmd.env("CPM_DESKTOP_APP", app_path);
        }
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => return self.fail_start(app, gen, format!("无法启动本机服务：{e}")),
        };
        let pid = child.id();
        // Windows：放进专属 Job（强杀 / 壳异常退出时连子进程一起结束）；Unix 的进程组上面 spawn 时已建
        if let Err(e) = proc_tree::adopt(&child) {
            self.note(&format!("本机服务 pid={pid}：{e}——强杀时只能按父子关系结束进程树"));
        }
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let stdin = child.stdin.take();
        {
            let mut g = lock(&self.inner);
            if g.generation != gen || g.phase == Phase::Stopping {
                // 拉起的这一瞬间被重试/退出取代了：立即收掉
                drop(g);
                stop_child(&self.log, Some(child), stdin);
                return;
            }
            g.child = Some(child);
            g.stdin = stdin;
            g.started_at = Instant::now();
        }
        self.note(&format!("本机服务 pid={pid}"));
        if let Some(s) = stdout {
            self.pump(app, gen, s, Stream::Out);
        }
        if let Some(s) = stderr {
            self.pump(app, gen, s, Stream::Err);
        }
        self.watch_exit(app, gen);
        self.watch_timeout(app, gen);
    }

    fn fail_start(self: &Arc<Self>, app: &AppHandle, gen: u64, message: String) {
        self.note(&message);
        self.fail_with(app, gen, Failure { message, kind: FailKind::Start });
    }

    /// 安装包不完整：错误态只给「打开下载页」「打开日志」。
    fn fail_incomplete(self: &Arc<Self>, app: &AppHandle, gen: u64, missing: &[&PathBuf]) {
        let list: Vec<String> = missing.iter().map(|m| m.display().to_string()).collect();
        let bundle = self.paths.app_bundle.as_ref().map(|b| b.display().to_string());
        self.note(&format!(
            "安装包不完整：缺少 {}（app={}）——多半打开的是构建中间产物，请从下载页重新安装",
            list.join("、"),
            bundle.as_deref().unwrap_or("（非 .app 运行）")
        ));
        let mut message = String::from(if cfg!(target_os = "macos") {
            "这个 CPM-o Desktop.app 不完整（缺少内置运行时），通常是打开了构建中间产物而不是安装包里的 App。请从下载页重新安装。\n"
        } else {
            "这份 CPM-o Desktop 不完整（缺少内置运行时），通常是直接运行了构建中间产物而不是安装好的程序。请从下载页重新安装。\n"
        });
        if let Some(b) = &bundle {
            message.push_str(&format!("\n当前打开的是：{b}"));
        }
        message.push_str("\n缺少：");
        for m in &list {
            message.push_str(&format!("\n  {m}"));
        }
        self.fail_with(app, gen, Failure { message, kind: FailKind::Incomplete });
    }

    fn fail_with(self: &Arc<Self>, app: &AppHandle, gen: u64, failure: Failure) {
        {
            let mut g = lock(&self.inner);
            if g.generation != gen || g.phase == Phase::Stopping {
                return;
            }
            g.set_failed(gen, failure);
        }
        self.show_failure(app);
    }

    /// 逐行读 sidecar 的一路输出（按字节切行，非 UTF-8 不会让读线程退出）。
    fn pump<R: Read + Send + 'static>(self: &Arc<Self>, app: &AppHandle, gen: u64, stream: R, kind: Stream) {
        let shell = self.clone();
        let app = app.clone();
        thread::spawn(move || {
            let mut reader = BufReader::new(stream);
            let mut buf = Vec::with_capacity(4096);
            loop {
                buf.clear();
                match reader.read_until(b'\n', &mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        while matches!(buf.last(), Some(b'\n' | b'\r')) {
                            buf.pop();
                        }
                        let line = String::from_utf8_lossy(&buf).into_owned();
                        shell.on_line(&app, gen, kind, line);
                    }
                }
            }
        });
    }

    fn on_line(self: &Arc<Self>, app: &AppHandle, gen: u64, kind: Stream, line: String) {
        self.log.write(if kind == Stream::Out { "out" } else { "err" }, &line);
        if kind == Stream::Out {
            if let Some(rest) = line.strip_prefix(appearance::LINE_PREFIX) {
                return self.on_appearance(app, gen, rest.trim());
            }
            if let Some(rest) = line.strip_prefix(pet::LINE_PREFIX) {
                return self.on_pet(app, gen, rest.trim());
            }
            if let Some(rest) = line.strip_prefix(PROGRESS_PREFIX) {
                return self.on_progress(app, gen, rest.trim());
            }
            if let Some(rest) = line.strip_prefix(READY_PREFIX) {
                return self.on_ready(app, gen, rest.trim());
            }
            if let Some(rest) = line.strip_prefix(FATAL_PREFIX) {
                return self.on_fatal(app, gen, rest.trim());
            }
        }
        if line.trim().is_empty() {
            return;
        }
        let mut g = lock(&self.inner);
        if g.generation == gen {
            g.tail.push_back(line);
            while g.tail.len() > TAIL_LINES {
                g.tail.pop_front();
            }
        }
    }

    /// `[cpm-harness:progress] <一行中文进度>`：sidecar 启动过程中的可选阶段进度，eval 给启动页的状态行
    /// （`window.cpmProgress`，与 cpmFail / cpmLoading 同一族）。就绪后的界面没有这个函数，行被静默忽略；
    /// 错误态下启动页的加载区是藏着的，也不会盖住错误信息。
    fn on_progress(self: &Arc<Self>, app: &AppHandle, gen: u64, message: &str) {
        {
            let g = lock(&self.inner);
            if g.generation != gen || g.phase == Phase::Stopping {
                return;
            }
        }
        let js = format!(
            "window.cpmProgress && window.cpmProgress({})",
            serde_json::to_string(message).unwrap_or_else(|_| "\"\"".into())
        );
        eval_main(app, js);
    }

    fn on_ready(self: &Arc<Self>, app: &AppHandle, gen: u64, raw: &str) {
        let url = match parse_local_url(raw) {
            Ok(u) => u,
            Err(why) => {
                return self.fail_start(app, gen, format!("本机服务报了一个不能用的地址：{raw}（{why}）"));
            }
        };
        let secs = {
            let mut g = lock(&self.inner);
            if g.generation != gen || !matches!(g.phase, Phase::Starting | Phase::Failed) || g.child.is_none() {
                return;
            }
            g.phase = Phase::Ready;
            g.base_url = Some(url.clone());
            g.failure = None;
            g.fatal = None;
            g.failures = 0;
            g.retry_not_before = None;
            g.started_at.elapsed().as_secs_f32()
        };
        self.note(&format!("本机服务就绪（{secs:.1}s）→ {url}"));
        navigate(app, url.clone());
        // 桌宠要等就绪才能建（页面在本机服务上）；pet 行先于 ready 行，期望此时已经记下了
        self.reconcile_pet_later(app, "本机服务就绪");
        // 指令操作覆盖层（每个显示器一扇透明点击穿透窗口）：页面同样在本机服务上，就绪后按显示器配置建齐
        self.reconcile_overlay_later(app, url, "本机服务就绪");
    }

    /// `[cpm-harness:appearance] {"theme":…,"appearance":…}`：记下期望外观（与 shell-state.json 不同就写盘），回主线程加 / 撤材质、
    /// 改窗口明暗、开关原生玻璃。sidecar 保证先于 ready 行打出：这里投递到主线程的 reconcile 排在 on_ready 的导航前面，
    /// 原生玻璃开关在界面解析样式表之前就位，页面一加载就是对的外观。
    fn on_appearance(self: &Arc<Self>, app: &AppHandle, gen: u64, raw: &str) {
        {
            let g = lock(&self.inner);
            if g.generation != gen || g.phase == Phase::Stopping {
                return;
            }
        }
        let desired = match appearance::parse_line(raw) {
            Ok(d) => d,
            Err(why) => return self.note(&format!("本机服务报了看不懂的外观行：{raw}（{why}），忽略")),
        };
        let change = self.appearance.set_desired(desired);
        self.note(&format!(
            "本机服务报告外观 {}{}",
            desired.describe(),
            if change.changed { "" } else { "（与当前期望相同）" }
        ));
        match &change.persist {
            Err(e) => self.note(&format!("外观：写 {} 失败（{e}），下次启动不会先上材质", self.appearance.state_file().display())),
            Ok(()) if change.wrote => self.note(&format!(
                "外观：已记住 {}（{}，下次启动在本机服务就绪前先按它）",
                desired.describe(),
                self.appearance.state_file().display()
            )),
            Ok(()) => {}
        }
        self.reconcile_later(app, "本机服务报告外观");
    }

    /// `[cpm-harness:pet] {"enabled":…,"pinMode":…,"startWithMainHidden":…,"allWorkspaces":…}`：记下期望（连同是第几代 sidecar 报的；
    /// 与 pet-state.json 不同就写盘），回主线程建 / 显示 / 隐藏 / 关闭桌宠窗口（src/pet.rs）。
    fn on_pet(self: &Arc<Self>, app: &AppHandle, gen: u64, raw: &str) {
        {
            let g = lock(&self.inner);
            if g.generation != gen || g.phase == Phase::Stopping {
                return;
            }
        }
        let desired = match pet::parse_line(raw) {
            Ok(d) => d,
            Err(why) => return self.note(&format!("本机服务报了看不懂的桌宠行：{raw}（{why}），忽略")),
        };
        let change = self.pet.set_desired(gen, desired);
        self.note(&format!(
            "本机服务报告桌宠 {}{}",
            desired.json(),
            if change.changed { "" } else { "（与当前期望相同）" }
        ));
        match &change.persist {
            Err(e) => self.note(&format!(
                "桌宠：写 {} 失败（{e}），下次启动不会按它决定主窗口先不先显示",
                self.pet.state_file().display()
            )),
            Ok(()) if change.wrote => self.note(&format!("桌宠：已记住 {}（{}）", desired.json(), self.pet.state_file().display())),
            Ok(()) => {}
        }
        self.reconcile_pet_later(app, "本机服务报告桌宠");
    }

    /// 投递到主线程 reconcile 桌宠窗口（已在主线程时立即执行）。
    fn reconcile_pet_later(self: &Arc<Self>, app: &AppHandle, why: &'static str) {
        let shell = self.clone();
        let h = app.clone();
        let _ = app.run_on_main_thread(move || pet::reconcile(&shell, &h, why));
    }

    /// 投递到主线程按当前显示器配置对齐覆盖层窗口（扑窗口 API 只能在主线程）。
    fn reconcile_overlay_later(self: &Arc<Self>, app: &AppHandle, base: Url, why: &'static str) {
        let shell = self.clone();
        let h = app.clone();
        let _ = app.run_on_main_thread(move || overlay::reconcile(&shell, &h, &base, why));
    }

    /// 投递到主线程隐藏全部覆盖层窗口（本机服务退出后页面已经死了，别盖在桌面上）。
    fn hide_overlay_later(self: &Arc<Self>, app: &AppHandle, why: &'static str) {
        let shell = self.clone();
        let h = app.clone();
        let _ = app.run_on_main_thread(move || overlay::hide_all(&shell, &h, why));
    }

    /// 主窗口被藏起来（不是最小化）时显示并聚焦它：启动时按「启动时隐藏主面板」先没显示、只留桌宠时关过主窗口……
    /// 之后一旦出错或桌宠不显示了，用户必须能看到主窗口。主窗口本来就开着时什么都不做（既有行为不变）。任意线程可调。
    fn show_main(&self, app: &AppHandle, why: &str) {
        if self.quitting.load(Ordering::SeqCst) {
            return;
        }
        let h = app.clone();
        let why = why.to_string();
        let _ = app.run_on_main_thread(move || {
            let Some(w) = h.get_webview_window(MAIN) else { return };
            if w.is_visible().unwrap_or(true) || w.is_minimized().unwrap_or(false) {
                return;
            }
            let _ = w.show();
            let _ = w.set_focus();
            h.state::<ShellState>().note(&format!("显示主窗口（{why}）"));
        });
    }

    /// 投递到主线程加 / 撤材质（碰 NSWindow / WKWebView 必须在主线程）。
    fn reconcile_later(self: &Arc<Self>, app: &AppHandle, why: &'static str) {
        let shell = self.clone();
        let h = app.clone();
        let _ = app.run_on_main_thread(move || shell.reconcile_now(&h, why));
    }

    /// 主线程：按期望外观 / 系统减少透明度加 / 撤材质、改窗口明暗、开关原生玻璃，状态变了就告诉页面；
    /// 切了原生玻璃开关就重新加载界面（见 reload_for_native_glass）。
    fn reconcile_now(&self, app: &AppHandle, why: &str) {
        if self.quitting.load(Ordering::SeqCst) {
            return; // 退出途中不再动窗口
        }
        let Some(w) = app.get_webview_window(MAIN) else { return };
        let Some(r) = self.appearance.reconcile(&w, why, &|line| self.note(line)) else { return };
        if r.native_toggled {
            self.reload_for_native_glass(&w, r.state.native_glass);
        }
        #[cfg(all(debug_assertions, target_os = "macos"))]
        selftest::after_appearance(&w, r.state);
    }

    /// 原生玻璃开关只在解析样式表时生效：切了之后，已经显示着的 sidecar 界面要重新加载一次才按新开关解析
    /// （开：之前被丢掉的 -apple-visual-effect 声明回来；关：原生表单控件 / 链接色回到标准档原样）。
    /// - 只在本机服务已就绪、主窗口正停在它的界面上时做；启动页不用原生玻璃，接下来导航到界面时自然按新开关解析——
    ///   启动时外观行先于 ready 行，所以首次进界面永远不需要重新加载。
    /// - 用「导航到当前地址」而不是 reload：WKWebView.URL 是「活动地址」（导航刚发起、还没提交时就已经是新地址），
    ///   reload 却重载「已提交」的文档——就绪导航还在途中时 reload 会把它取消、重载启动页，窗口就停在启动页上了。
    /// - 不会循环：只在开关真的切换（边沿）时做，而开关只随外观行 / 减少透明度变化；页面加载本身不改变它们。
    ///   前端改完外观自己也会整页重载，两者叠加最多多载一次（先到的那次被后到的取消）。
    fn reload_for_native_glass(&self, w: &WebviewWindow<Wry>, on: bool) {
        let what = if on { "已打开" } else { "已关闭" };
        let current = w.url().ok();
        let page = current.as_ref().map(|u| u.scheme().to_string()).unwrap_or_default();
        let on_sidecar = self.ready_base().zip(current.as_ref()).is_some_and(|(base, url)| url.origin() == base.origin());
        match current {
            Some(url) if on_sidecar && appearance::reload_after_native_toggle(&page) => {
                self.note(&format!("外观：原生玻璃开关{what}，重新加载界面（已解析的样式表不会按新开关重新解析）→ {url}"));
                if let Err(e) = w.navigate(url) {
                    self.note(&format!("外观：重新加载界面失败（{e}），界面要到下次加载才按新开关显示"));
                }
            }
            _ => self.note(&format!(
                "外观：原生玻璃开关{what}（当前页面 {}，不是本机服务界面，不用重新加载；进界面时按新开关解析）",
                if page.is_empty() { "未知" } else { &page }
            )),
        }
    }

    fn on_fatal(self: &Arc<Self>, app: &AppHandle, gen: u64, reason: &str) {
        let reason = if reason.is_empty() { "本机服务报告了致命错误".to_string() } else { reason.to_string() };
        let show = {
            let mut g = lock(&self.inner);
            if g.generation != gen {
                return;
            }
            g.fatal = Some(reason.clone());
            if matches!(g.phase, Phase::Starting | Phase::Failed) {
                g.set_failed(gen, Failure { message: reason, kind: FailKind::Start });
                true
            } else {
                false // 就绪后的 fatal：留给退出处理当原因
            }
        };
        if show {
            self.show_failure(app);
        }
    }

    /// 轮询子进程是否退出（不能阻塞 wait：重试/退出时别的线程要能拿走 Child 去收尸）。
    fn watch_exit(self: &Arc<Self>, app: &AppHandle, gen: u64) {
        let shell = self.clone();
        let app = app.clone();
        thread::spawn(move || loop {
            thread::sleep(Duration::from_millis(100));
            let status = {
                let mut g = lock(&shell.inner);
                if g.generation != gen {
                    return;
                }
                let Some(child) = g.child.as_mut() else { return };
                match child.try_wait() {
                    Ok(None) => continue,
                    Ok(Some(st)) => {
                        let pid = child.id();
                        g.child = None;
                        g.stdin = None;
                        proc_tree::release(pid);
                        st
                    }
                    Err(e) => {
                        drop(g);
                        shell.note(&format!("无法查询本机服务状态：{e}"));
                        return;
                    }
                }
            };
            shell.on_exit(&app, gen, status);
            return;
        });
    }

    fn on_exit(self: &Arc<Self>, app: &AppHandle, gen: u64, status: ExitStatus) {
        let how = describe_exit(status);
        self.note(&format!("本机服务已退出（{how}）"));
        let mut g = lock(&self.inner);
        if g.generation != gen || g.phase == Phase::Stopping {
            return;
        }
        let was_ready = g.phase == Phase::Ready;
        let fatal = g.fatal.take();
        g.base_url = None;
        if was_ready && status.code() == Some(0) {
            // 就绪后正常退出 = 用户在界面里点了退出，或更新程序要换包重启：壳跟着走，
            // 否则只剩一个顶着死页面的窗口，换包脚本也会一直等壳的 pid。
            g.phase = Phase::Stopping;
            drop(g);
            self.note("本机服务在就绪后正常退出，壳随之退出");
            app.exit(0);
            return;
        }
        let message = match fatal {
            Some(f) => f,
            None if was_ready => format!("本机服务意外退出（{how}）。点「重启」重新拉起，或打开日志看原因。"),
            None => format!("本机服务启动失败（{how}）"),
        };
        let kind = if was_ready { FailKind::Crash } else { FailKind::Start };
        g.set_failed(gen, Failure { message, kind });
        drop(g);
        if was_ready {
            // 界面在 sidecar 那边，它没了窗口就是一张死页面：导航回启动页，
            // 页面加载完成后 on_page_load 会把错误态补上。
            navigate(app, splash_url());
            // 桌宠页同样死了：收起桌宠；只留桌宠时主窗口是藏着的，必须拿出来显示错误态
            self.show_main(app, "本机服务就绪后异常退出");
            self.reconcile_pet_later(app, "本机服务退出");
            // 覆盖层页同样死了：全部收起
            self.hide_overlay_later(app, "本机服务就绪后异常退出");
        } else {
            self.show_failure(app);
        }
    }

    fn watch_timeout(self: &Arc<Self>, app: &AppHandle, gen: u64) {
        let shell = self.clone();
        let app = app.clone();
        thread::spawn(move || {
            thread::sleep(READY_TIMEOUT);
            {
                let mut g = lock(&shell.inner);
                if g.generation != gen || g.phase != Phase::Starting {
                    return;
                }
                let message = format!(
                    "本机服务 {} 秒内没有就绪。它可能还在初始化，也可能卡住了——打开日志看看，或点「重试」重新启动。",
                    READY_TIMEOUT.as_secs()
                );
                g.set_failed(gen, Failure { message, kind: FailKind::Start });
            }
            shell.note("等待就绪握手超时");
            shell.show_failure(&app);
        });
    }

    /// 在启动页上显示当前的失败信息（启动页未加载完时 eval 会落空，on_page_load 会再补一次）。
    fn show_failure(self: &Arc<Self>, app: &AppHandle) {
        let Some(js) = self.failure_js() else { return };
        // 启动时按「启动时隐藏主面板」没显示主窗口 / 只留桌宠时：错误态必须让人看见
        self.show_main(app, "错误态");
        self.reconcile_pet_later(app, "错误态");
        eval_main(app, js);
        #[cfg(all(debug_assertions, target_os = "macos"))]
        selftest::after_failure(app);
    }

    /// `window.cpmFail(msg, logPath, opts, kind)`：opts = { tail, restart, failures, retryInMs }，
    /// kind = incomplete | start | crash（启动页据此换标题与按钮）。
    fn failure_js(&self) -> Option<String> {
        let g = lock(&self.inner);
        let f = g.failure.as_ref()?;
        let tail: Vec<&str> = g.tail.iter().map(String::as_str).collect();
        let retry_in_ms = g
            .retry_not_before
            .map(|t| t.saturating_duration_since(Instant::now()).as_millis() as u64)
            .unwrap_or(0);
        let opts = serde_json::json!({
            "tail": tail.join("\n"),
            "restart": f.kind == FailKind::Crash,
            "failures": g.failures,
            "retryInMs": retry_in_ms,
            // 这个构建有没有下载页（CPM_HOMEPAGE_URL）：没有就别给「打开下载页」按钮
            "downloadPage": !DOWNLOAD_PAGE.is_empty(),
        });
        Some(format!(
            "window.cpmFail && window.cpmFail({}, {}, {}, {})",
            serde_json::to_string(&f.message).unwrap_or_else(|_| "\"\"".into()),
            serde_json::to_string(&self.paths.log.display().to_string()).unwrap_or_else(|_| "\"\"".into()),
            opts,
            serde_json::to_string(f.kind.as_str()).unwrap_or_else(|_| "\"start\"".into())
        ))
    }

    fn on_page_load(&self, w: &WebviewWindow<Wry>, payload: &PageLoadPayload<'_>) {
        #[cfg(all(debug_assertions, target_os = "macos"))]
        selftest::on_page_event(payload.event() == PageLoadEvent::Finished);
        if payload.event() != PageLoadEvent::Finished {
            return;
        }
        // 外观状态重放（启动页、sidecar 界面、重新加载都要）：之前 eval 进去的状态随旧文档一起没了
        self.appearance.replay(w);
        if is_splash(payload.url()) {
            // 回到启动页（首次加载 / 就绪后崩溃导航回来 / 用户重新加载）：若已有失败信息就补上错误态
            if let Some(js) = self.failure_js() {
                let _ = w.eval(js);
                #[cfg(all(debug_assertions, target_os = "macos"))]
                selftest::after_failure(w.app_handle());
            }
        }
        #[cfg(all(debug_assertions, target_os = "macos"))]
        selftest::on_page_load(w, payload.url());
    }

    /// 启动页上「重试 / 重启」：收掉旧进程（如果还活着），换一代重新拉起。
    /// 安装包不完整、或还在连续失败的退避期内时拒绝（启动页按钮本来就是隐藏/禁用的，这里是兜底），
    /// 并把错误态重新画一遍——启动页点按钮时已经乐观地切回了加载态。
    fn retry(self: &Arc<Self>, app: &AppHandle) {
        let (old_child, old_stdin, gen) = {
            let mut g = lock(&self.inner);
            if self.quitting.load(Ordering::SeqCst) || matches!(g.phase, Phase::Stopping | Phase::Ready) {
                return;
            }
            let refuse = if g.failure.as_ref().is_some_and(|f| f.kind == FailKind::Incomplete) {
                Some("安装包不完整，忽略重试（缺的文件不会因为重试出现）".to_string())
            } else {
                g.retry_not_before
                    .and_then(|t| t.checked_duration_since(Instant::now()))
                    .filter(|left| !left.is_zero())
                    .map(|left| {
                        format!(
                            "已连续失败 {} 次，退避中（还剩 {:.0} 秒），忽略这次重试",
                            g.failures,
                            left.as_secs_f32().ceil()
                        )
                    })
            };
            if let Some(why) = refuse {
                drop(g);
                self.note(&why);
                self.show_failure(app);
                return;
            }
            g.generation += 1;
            g.phase = Phase::Starting;
            g.failure = None;
            g.fatal = None;
            g.base_url = None;
            g.tail.clear();
            (g.child.take(), g.stdin.take(), g.generation)
        };
        self.note("启动页上点了重试/重启");
        eval_main(app, "window.cpmLoading && window.cpmLoading()".into());
        let shell = self.clone();
        let app = app.clone();
        thread::spawn(move || {
            stop_child(&shell.log, old_child, old_stdin);
            shell.start(&app, gen);
        });
    }

    /// 壳退出时的收尾（幂等）：关 stdin → 最多等 5 秒 → 杀进程组。
    fn shutdown(&self, why: &str) {
        if self.quitting.swap(true, Ordering::SeqCst) {
            return;
        }
        let (child, stdin) = {
            let mut g = lock(&self.inner);
            g.generation += 1;
            g.phase = Phase::Stopping;
            (g.child.take(), g.stdin.take())
        };
        self.note(&format!("壳退出（{why}），收尾本机服务"));
        stop_child(&self.log, child, stdin);
    }

    fn ready_base(&self) -> Option<Url> {
        let g = lock(&self.inner);
        if g.phase == Phase::Ready {
            g.base_url.clone()
        } else {
            None
        }
    }

    /// 菜单深链：「关于」「检查更新…」→ `<baseURL>settings?group=about`。未就绪时忽略。
    fn deep_link(&self, app: &AppHandle, rel: &str) {
        let Some(base) = self.ready_base() else {
            self.note(&format!("本机服务未就绪，忽略菜单深链 {rel}"));
            return;
        };
        match base.join(rel) {
            Ok(url) => {
                if let Some(w) = app.get_webview_window(MAIN) {
                    let _ = w.show();
                    let _ = w.set_focus();
                }
                navigate(app, url);
            }
            Err(e) => self.note(&format!("拼深链失败：{base} + {rel}：{e}")),
        }
    }

    /// 「在浏览器中打开」：优先带上当前页面（同源时），否则打开首页。
    fn open_in_browser(&self, app: &AppHandle) {
        let Some(base) = self.ready_base() else {
            self.note("本机服务未就绪，没有可在浏览器中打开的地址");
            return;
        };
        let current = app
            .get_webview_window(MAIN)
            .and_then(|w| w.url().ok())
            .filter(|u| u.origin() == base.origin());
        self.open_external(vec![OsString::from(current.unwrap_or(base).as_str())]);
    }

    fn open_logs(&self) {
        let target = if self.paths.log.is_file() {
            self.paths.log.clone()
        } else {
            let dir = self.paths.log.parent().map(Path::to_path_buf).unwrap_or_else(|| self.paths.home.clone());
            let _ = fs::create_dir_all(&dir);
            dir
        };
        self.note(&format!("打开日志 {}", target.display()));
        self.open_external(vec![target.into_os_string()]);
    }

    fn open_data_dir(&self) {
        let _ = fs::create_dir_all(&self.paths.home);
        self.open_external(vec![self.paths.home.clone().into_os_string()]);
    }

    /// 「安装包不完整」错误态上的「打开下载页」。
    fn open_download(&self) {
        // 构建时没注入 CPM_HOMEPAGE_URL：按钮本来就不该出现（failure_js 的 downloadPage=false），
        // 真被绕过来调（直呼 IPC）也只记一行，不去 open 一个空地址
        if DOWNLOAD_PAGE.is_empty() {
            self.note("这个构建没有下载页（构建时未注入 CPM_HOMEPAGE_URL），忽略");
            return;
        }
        self.note(&format!("打开下载页 {DOWNLOAD_PAGE}"));
        self.open_external(vec![OsString::from(DOWNLOAD_PAGE)]);
    }

    /// `open …`（浏览器 / Finder / 控制台）。调试构建设了 CPM_DESKTOP_SELFTEST_NO_OPEN 时只记日志不真打开，
    /// 自动化回归点「打开下载页」「打开日志」时不会弹出浏览器和 Finder。
    fn open_external(&self, args: Vec<OsString>) {
        #[cfg(debug_assertions)]
        if env::var_os("CPM_DESKTOP_SELFTEST_NO_OPEN").is_some() {
            let shown: Vec<String> = args.iter().map(|a| a.to_string_lossy().into_owned()).collect();
            self.note(&format!("（自测，不真打开）open {}", shown.join(" ")));
            return;
        }
        open_detached(args);
    }

    /// 页面里的下载（导出 zip、blob 另存）：存到「下载」目录，完成后在 Finder 里选中。
    /// 不挂这个回调时 WKWebView 会直接取消下载，页面上点了没反应。
    fn on_download(&self, event: DownloadEvent<'_>) -> bool {
        match event {
            DownloadEvent::Requested { url, destination } => {
                self.note(&format!("下载 {url} → {}", destination.display()));
                lock(&self.downloads).insert(url.to_string(), destination.clone());
                true
            }
            DownloadEvent::Finished { url, path, success } => {
                let dest = path.or_else(|| lock(&self.downloads).remove(url.as_str()));
                self.note(&format!(
                    "下载{}：{url}",
                    if success { "完成" } else { "失败" }
                ));
                if let (true, Some(dest)) = (success, dest) {
                    self.open_external(vec![OsString::from("-R"), dest.into_os_string()]);
                }
                true
            }
            _ => true,
        }
    }
}

/// 关 stdin → 最多等 STOP_GRACE → SIGKILL 整个进程组（Windows：结束 Job 里的整棵树）→ 收尸。
fn stop_child(log: &Log, child: Option<Child>, stdin: Option<ChildStdin>) {
    drop(stdin);
    let Some(mut child) = child else { return };
    let pid = child.id();
    let t0 = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(st)) => {
                log.write(
                    "shell",
                    &format!("本机服务 pid={pid} 已退出（{}，用时 {:.1}s）", describe_exit(st), t0.elapsed().as_secs_f32()),
                );
                proc_tree::release(pid);
                return;
            }
            Ok(None) if t0.elapsed() < STOP_GRACE => thread::sleep(Duration::from_millis(50)),
            _ => break,
        }
    }
    log.write(
        "shell",
        &format!("本机服务 pid={pid} {} 秒内没有退出，强制结束整个进程组", STOP_GRACE.as_secs()),
    );
    if let Some(how) = proc_tree::kill_tree(pid) {
        log.write("shell", &how);
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn describe_exit(st: ExitStatus) -> String {
    if let Some(code) = st.code() {
        return format!("退出码 {code}");
    }
    describe_signal(st)
}

#[cfg(not(unix))]
fn describe_signal(_st: ExitStatus) -> String {
    "原因未知".into()
}

#[cfg(unix)]
fn describe_signal(st: ExitStatus) -> String {
    match st.signal() {
        Some(9) => "被 SIGKILL 强制结束".into(),
        Some(15) => "被 SIGTERM 终止".into(),
        Some(11) => "崩溃：SIGSEGV".into(),
        Some(6) => "崩溃：SIGABRT".into(),
        Some(sig) => format!("被信号 {sig} 终止"),
        None => "原因未知".into(),
    }
}

/// 握手地址只接受本机回环的 http(s)——主窗口绝不导航到 sidecar 报来的任意地址。
fn parse_local_url(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw).map_err(|e| e.to_string())?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err("只接受 http(s)".into());
    }
    match url.host_str() {
        Some("127.0.0.1") | Some("localhost") | Some("[::1]") => Ok(url),
        _ => Err("只接受本机回环地址".into()),
    }
}

fn splash_url() -> Url {
    Url::parse(SPLASH_URL).expect("启动页地址常量非法")
}

/// 页面是不是本地启动页（不是 sidecar 的界面）：tauri://localhost；Windows 上是 http://tauri.localhost。
fn is_splash(url: &Url) -> bool {
    url.scheme() == "tauri" || (cfg!(windows) && url.scheme() == "http" && url.host_str() == Some("tauri.localhost"))
}

/// 碰 WKWebView 必须回主线程（后台线程直接调会崩）。
fn navigate(app: &AppHandle, url: Url) {
    let h = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(w) = h.get_webview_window(MAIN) {
            let _ = w.navigate(url);
        }
    });
}

fn eval_main(app: &AppHandle, js: String) {
    let h = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(w) = h.get_webview_window(MAIN) {
            let _ = w.eval(js);
        }
    });
}

/// `open …`，不阻塞调用方（在后台线程里等它结束，免得留僵尸进程）。
/// Windows 上换成 explorer（`-R <路径>` = 在资源管理器里选中）；其它平台 xdg-open
/// （没有通用的「在文件管理器里选中某个文件」，`-R <路径>` 打开所在目录——与 sidecar desktop-open.ts 同口径）。
fn open_detached(args: Vec<OsString>) {
    thread::spawn(move || {
        #[cfg(target_os = "macos")]
        let mut cmd = {
            let mut c = Command::new("/usr/bin/open");
            c.args(args);
            c
        };
        #[cfg(windows)]
        let mut cmd = {
            let mut c = Command::new("explorer.exe");
            match args.as_slice() {
                [flag, path] if flag == "-R" => {
                    let mut sel = OsString::from("/select,");
                    sel.push(path);
                    c.arg(sel);
                }
                _ => {
                    c.args(args);
                }
            }
            c
        };
        #[cfg(not(any(target_os = "macos", windows)))]
        let mut cmd = {
            let mut c = Command::new("xdg-open");
            match args.as_slice() {
                [flag, path] if flag == "-R" => {
                    c.arg(Path::new(path).parent().unwrap_or(Path::new(path)));
                }
                _ => {
                    c.args(args);
                }
            }
            c
        };
        let _ = cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
    });
}

// ─── 启动页调用的三个命令 ────────────────────────────────────────────

#[tauri::command]
fn desktop_retry(app: AppHandle, shell: tauri::State<'_, ShellState>) {
    shell.retry(&app);
}

#[tauri::command]
fn desktop_open_logs(shell: tauri::State<'_, ShellState>) {
    shell.open_logs();
}

#[tauri::command]
fn desktop_open_download(shell: tauri::State<'_, ShellState>) {
    shell.open_download();
}

// ─── 菜单语言 ────────────────────────────────────────────────────────

/// 按当前语言重建原生菜单栏：macOS 换 App 级菜单；Windows / Linux 只换主窗口那条
/// （见 build_menu 的平台注释）。菜单项 id 不变，on_menu_event 的处理照旧。
fn rebuild_menu(app: &AppHandle, lang: menu_i18n::Lang) -> tauri::Result<()> {
    #[cfg(target_os = "macos")]
    {
        let _ = app.set_menu(build_menu(app, lang)?)?;
    }
    #[cfg(not(target_os = "macos"))]
    if let Some(w) = app.get_webview_window(MAIN) {
        let _ = w.set_menu(build_menu(app, lang)?)?;
    }
    Ok(())
}

/// 主窗口页面报来界面语言（i18n）：原生菜单跟着切（zh 开头 = 中文，其余先回落英文，见 src/menu_i18n.rs）。
/// 语言变了才重建菜单栏；报来不认识的码 / 老壳没有这条命令都只影响菜单语言，不影响别的。
#[tauri::command]
fn desktop_report_locale(app: AppHandle, shell: tauri::State<'_, ShellState>, locale: String) {
    let lang = menu_i18n::from_locale(&locale);
    if !shell.set_menu_lang(lang) {
        return;
    }
    shell.note(&format!("菜单语言：界面报来 {locale:?} → {}", lang.name()));
    if let Err(e) = rebuild_menu(&app, lang) {
        shell.note(&format!("菜单语言：重建菜单栏失败（{e}），下次语言变化再试"));
    }
}

// ─── 菜单 ────────────────────────────────────────────────────────────

/// Windows / Linux 菜单栏的自定义项（macOS 用系统预定义项，见 build_menu）。
const MENU_QUIT: &str = "quit";
const MENU_FULLSCREEN: &str = "toggle-fullscreen";
const MENU_MINIMIZE: &str = "minimize";
const MENU_MAXIMIZE: &str = "toggle-maximize";

/// macOS：App 级菜单栏（应用菜单 / 编辑 / 视图 / 窗口）。文案按菜单语言取（src/menu_i18n.rs）。
#[cfg(target_os = "macos")]
fn build_menu(app: &AppHandle, lang: menu_i18n::Lang) -> tauri::Result<Menu<Wry>> {
    let t = menu_i18n::texts(lang);
    let app_menu = Submenu::with_items(
        app,
        "CPM-o Desktop",
        true,
        &[
            &MenuItem::with_id(app, "about", t.about, true, None::<&str>)?,
            &MenuItem::with_id(app, "check-update", t.check_update, true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, Some(t.services))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, Some(t.hide_app))?,
            &PredefinedMenuItem::hide_others(app, Some(t.hide_others))?,
            &PredefinedMenuItem::show_all(app, Some(t.show_all))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, Some(t.quit_app))?,
        ],
    )?;
    // 没有 Edit 菜单时 WKWebView 里 ⌘C/⌘V/⌘A 全部失效——这些按键靠菜单项的快捷键分发到第一响应者。
    let edit_menu = Submenu::with_items(
        app,
        t.edit_menu,
        true,
        &[
            &PredefinedMenuItem::undo(app, Some(t.undo))?,
            &PredefinedMenuItem::redo(app, Some(t.redo))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, Some(t.cut))?,
            &PredefinedMenuItem::copy(app, Some(t.copy))?,
            &PredefinedMenuItem::paste(app, Some(t.paste))?,
            &PredefinedMenuItem::select_all(app, Some(t.select_all))?,
        ],
    )?;
    let view_menu = Submenu::with_items(
        app,
        t.view_menu,
        true,
        &[
            &MenuItem::with_id(app, "reload", t.reload, true, Some("CmdOrCtrl+R"))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "open-browser", t.open_browser, true, None::<&str>)?,
            &MenuItem::with_id(app, "open-data", t.open_data, true, None::<&str>)?,
            &MenuItem::with_id(app, "open-logs", t.open_logs, true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::fullscreen(app, Some(t.fullscreen_mac))?,
        ],
    )?;
    let window_menu = Submenu::with_items(
        app,
        t.window_menu,
        true,
        &[
            &PredefinedMenuItem::minimize(app, Some(t.minimize))?,
            &PredefinedMenuItem::maximize(app, Some(t.zoom))?,
            &PredefinedMenuItem::separator(app)?,
            // 桌宠（src/pet.rs）：显示 / 隐藏 = 在主窗口页面里写 pet.pinMode；隐藏主面板只在桌宠可见时生效
            &MenuItem::with_id(app, pet::MENU_SHOW_PET, t.show_pet, true, None::<&str>)?,
            &MenuItem::with_id(app, pet::MENU_HIDE_PET, t.hide_pet, true, None::<&str>)?,
            &MenuItem::with_id(app, pet::MENU_HIDE_MAIN, t.hide_main_bar, true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::close_window(app, Some(t.close_window))?,
        ],
    )?;
    let _ = window_menu.set_as_windows_menu_for_nsapp();
    Menu::with_items(app, &[&app_menu, &edit_menu, &view_menu, &window_menu])
}

/// Windows / Linux：菜单栏只挂在主窗口上（create_main_window）——App 级菜单在这两个平台会被挂到每一扇窗口上，
/// 桌宠窗口也会长出一条菜单栏。按这两个平台的习惯排成 文件 / 视图 / 窗口 / 帮助：
/// - 没有 macOS 应用菜单里的服务 / 隐藏 / 全部显示；「关于」「检查更新…」放进「帮助」，「退出」放进「文件」；
/// - 不放「编辑」菜单：复制 / 粘贴 / 撤销等快捷键 WebView2 / WebKitGTK 自己就处理，菜单快捷键反而会先于网页截获 Ctrl+C；
/// - 退出 / 全屏 / 最小化 / 最大化用自定义项（预定义项在这两个平台支持不全，GTK 上全屏、撤销等是空项）。
#[cfg(not(target_os = "macos"))]
fn build_menu(app: &AppHandle, lang: menu_i18n::Lang) -> tauri::Result<Menu<Wry>> {
    let t = menu_i18n::texts(lang);
    let file_menu = Submenu::with_items(
        app,
        t.file_menu,
        true,
        &[
            &MenuItem::with_id(app, "open-browser", t.open_browser, true, None::<&str>)?,
            &MenuItem::with_id(app, "open-data", t.open_data, true, None::<&str>)?,
            &MenuItem::with_id(app, "open-logs", t.open_logs, true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, MENU_QUIT, t.quit_file, true, Some("CmdOrCtrl+Q"))?,
        ],
    )?;
    let view_menu = Submenu::with_items(
        app,
        t.view_menu,
        true,
        &[
            &MenuItem::with_id(app, "reload", t.reload, true, Some("CmdOrCtrl+R"))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, MENU_FULLSCREEN, t.fullscreen, true, Some("F11"))?,
        ],
    )?;
    let window_menu = Submenu::with_items(
        app,
        t.window_menu,
        true,
        &[
            &MenuItem::with_id(app, MENU_MINIMIZE, t.minimize, true, None::<&str>)?,
            &MenuItem::with_id(app, MENU_MAXIMIZE, t.maximize_restore, true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, pet::MENU_SHOW_PET, t.show_pet, true, None::<&str>)?,
            &MenuItem::with_id(app, pet::MENU_HIDE_PET, t.hide_pet, true, None::<&str>)?,
            &MenuItem::with_id(app, pet::MENU_HIDE_MAIN, t.hide_main_bar, true, None::<&str>)?,
        ],
    )?;
    let help_menu = Submenu::with_items(
        app,
        t.help_menu,
        true,
        &[
            &MenuItem::with_id(app, "check-update", t.check_update, true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "about", t.about, true, None::<&str>)?,
        ],
    )?;
    Menu::with_items(app, &[&file_menu, &view_menu, &window_menu, &help_menu])
}

fn on_menu(app: &AppHandle, id: &str) {
    let shell = app.state::<ShellState>().inner().clone();
    // 桌宠右键菜单（id 带 `pet:` 前缀，去掉后就是契约 §5 的 id）
    if let Some(cmd) = pet::strip_menu_id(id) {
        return pet::on_menu_command(&shell, app, cmd);
    }
    match id {
        "about" | "check-update" => shell.deep_link(app, "settings?group=about"),
        "reload" => {
            if let Some(w) = app.get_webview_window(MAIN) {
                let _ = w.reload();
            }
        }
        "open-browser" => shell.open_in_browser(app),
        "open-data" => shell.open_data_dir(),
        "open-logs" => shell.open_logs(),
        // 以下四项只有 Windows / Linux 的菜单栏有（macOS 用系统预定义项）
        MENU_QUIT => app.exit(0),
        MENU_FULLSCREEN | MENU_MINIMIZE | MENU_MAXIMIZE => {
            if let Some(w) = app.get_webview_window(MAIN) {
                let _ = match id {
                    MENU_FULLSCREEN => w.set_fullscreen(!w.is_fullscreen().unwrap_or(false)),
                    MENU_MINIMIZE => w.minimize(),
                    _ if w.is_maximized().unwrap_or(false) => w.unmaximize(),
                    _ => w.maximize(),
                };
            }
        }
        pet::MENU_SHOW_PET => pet::put_pin_mode(&shell, app, pet::PinMode::AlwaysOnTop, "菜单栏「显示桌宠」"),
        pet::MENU_HIDE_PET => pet::put_pin_mode(&shell, app, pet::PinMode::Hidden, "菜单栏「隐藏桌宠」"),
        pet::MENU_HIDE_MAIN => pet::hide_main(&shell, app, "菜单栏「隐藏主面板（只留桌宠）」"),
        _ => {}
    }
}

// ─── 主窗口 ──────────────────────────────────────────────────────────

fn create_main_window(app: &AppHandle, shell: &ShellState) -> Result<(), Box<dyn std::error::Error>> {
    let conf = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == MAIN)
        .cloned()
        .ok_or("tauri.conf.json 里没有 label=main 的窗口")?;
    let on_dl = shell.clone();
    let on_load = shell.clone();
    let on_new = shell.clone();
    let builder = WebviewWindowBuilder::from_config(app, &conf)?
        // 上次设了「启动时隐藏主面板」（且桌宠开着、没暂时隐藏）：主窗口先不显示，本机服务就绪后只出桌宠；
        // 失败 / 超时 / 桌宠不显示时 show_main 会把它拿出来
        .visible(!shell.pet.start_main_hidden())
        // 桌宠持有会话时主窗口的对话页靠管理 WS 推送（interaction.frame）实时跟随：被藏起来 / 盖住期间也不让 WebKit
        // 节流或挂起它（与 pet.rs 的桌宠窗口同一策略；macOS 14+ 生效）——否则再显示时要等定时器与推送处理恢复才动
        .background_throttling(BackgroundThrottlingPolicy::Disabled)
        // window.open / target=_blank：交给系统默认浏览器（页面里的「接口文档」、外链都走这里）
        .on_new_window(move |url, _features| {
            if matches!(url.scheme(), "http" | "https" | "mailto") {
                on_new.note(&format!("新窗口请求 → 系统浏览器：{url}"));
                on_new.open_external(vec![OsString::from(url.as_str())]);
            }
            NewWindowResponse::Deny
        })
        .on_download(move |_w: Webview<Wry>, event| on_dl.on_download(event))
        .on_page_load(move |w, payload| on_load.on_page_load(&w, &payload));
    // Windows / Linux：菜单栏只挂主窗口（App 级菜单在这两个平台会挂到每一扇窗口上，见 build_menu）
    #[cfg(not(target_os = "macos"))]
    let builder = builder.menu(build_menu(app, shell.menu_lang())?);
    let w = builder.build()?;
    // Linux：窗口 / 任务切换图标。generate_context! 在 Linux 上取 bundle.icon 里第一张 png（32×32，放大后糊），换 256×256
    #[cfg(target_os = "linux")]
    let _ = w.set_icon(tauri::include_image!("icons/128x128@2x.png"));
    // 关主窗口：桌宠可见时只隐藏主窗口；藏着的桌宠窗口还在时照旧退出 App（见 pet::on_main_close_requested）
    let on_close = shell.clone();
    let h = app.clone();
    w.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            pet::on_main_close_requested(&on_close, &h, api);
        }
    });
    Ok(())
}

/// 日志里的系统版本（判断走了哪条材质分支用）。
#[cfg(target_os = "macos")]
fn platform_note() -> String {
    format!("（AppKit {}）", appearance::platform::appkit_version())
}

#[cfg(not(target_os = "macos"))]
fn platform_note() -> String {
    String::new()
}

/// 外观的原生层接线（setup 里、主窗口创建之后调用，主线程）：
/// - 窗口聚焦时重查「减少透明度」（兜底；正常靠系统通知），尺寸 / 全屏变化时重算 overlay 标题栏高度；
/// - 系统「减少透明度」开关变化 → 重算；
/// - 启动即生效：按 shell-state.json 里上次的外观先上材质、定窗口明暗、开原生玻璃（sidecar 就绪前、导航到界面之前；
///   外观行来了再按它校正）。
fn install_appearance(app: &AppHandle, shell: &ShellState) {
    let Some(w) = app.get_webview_window(MAIN) else { return };
    let on_event = shell.clone();
    let h = app.clone();
    let win = w.clone();
    w.on_window_event(move |event| match event {
        WindowEvent::Focused(true) => on_event.reconcile_now(&h, "窗口获得焦点，重查「减少透明度」"),
        WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
            on_event.appearance.refresh_inset(&win, &|line| on_event.note(line));
        }
        _ => {}
    });
    let on_system = shell.clone();
    let h = app.clone();
    appearance::observe_system_changes(move || on_system.reconcile_now(&h, "系统「减少透明度」设置变化"));
    let desired = shell.appearance.desired();
    if desired.theme == Theme::Glass {
        shell.note(&format!(
            "外观：按上次保存的 glass 先上材质（{}；本机服务就绪前、进界面之前，它报来的外观行为准）",
            desired.describe()
        ));
    }
    shell.reconcile_now(app, "启动");
}

fn main() {
    // 单实例守卫必须是第一步（src/instance.rs）：Shell::new 会开日志、读桌宠状态，往后还会拉起本机服务——
    // 第二个实例这些都不该碰。已有实例在跑（Windows 上已顺手把它的主窗口带到前台）就以退出码 0 结束，
    // 对用户这就是「第二次双击把已开的窗口点出来」。守卫持有到 main 结束，锁随进程退出释放。
    let _instance = match instance::acquire() {
        Some(guard) => guard,
        None => std::process::exit(0),
    };
    let shell: ShellState = Arc::new(Shell::new(Paths::resolve()));
    {
        let p = &shell.paths;
        shell.note(&format!(
            "CPM-o Desktop 桌面壳 v{} 启动（pid {}）",
            env!("CARGO_PKG_VERSION"),
            std::process::id()
        ));
        shell.note(&format!(
            "app={} node={} payload={} home={}",
            p.app_bundle.as_ref().map(|a| a.display().to_string()).unwrap_or_else(|| "（非 .app 运行）".into()),
            p.node.display(),
            p.payload.display(),
            p.home.display()
        ));
        shell.note(&format!(
            "外观能力 {}{}；上次保存的外观 {}（{}）",
            shell.appearance.features(),
            platform_note(),
            shell.appearance.desired().describe(),
            shell.appearance.state_file().display()
        ));
        shell.note(&format!(
            "菜单语言：按系统语言定缺省 {}（页面加载后按界面语言换，见 desktop_report_locale）",
            shell.menu_lang().name()
        ));
        shell.note(&match shell.pet.boot() {
            Some(f) => format!(
                "桌宠：上次的状态 {}，位置 {}（{}）{}",
                f.desired.json(),
                f.pos.map(|(x, y)| format!("{},{}", pet::js_num(x), pet::js_num(y))).unwrap_or_else(|| "未记住".into()),
                shell.pet.state_file().display(),
                if shell.pet.start_main_hidden() {
                    "；启动时隐藏主面板：主窗口先不显示，本机服务就绪后只显示桌宠（失败 / 超时会把主窗口显示出来）"
                } else {
                    ""
                }
            ),
            None => format!("桌宠：没有可用的 {}（第一次运行 / 已删除 / 读不懂），主窗口照常显示", shell.pet.state_file().display()),
        });
    }

    let builder = tauri::Builder::default().manage(shell.clone());
    // App 级菜单只在 macOS 设；Windows / Linux 的菜单栏由 create_main_window 挂在主窗口上（见 build_menu）。
    // on_menu_event 是全局监听：主窗口菜单栏、桌宠右键菜单的事件都从这里进。菜单语言先按系统语言定
    // （detect_os_lang），页面加载后 desktop_report_locale 报来界面语言再换。
    #[cfg(target_os = "macos")]
    let menu_shell = shell.clone();
    #[cfg(target_os = "macos")]
    let builder = builder.menu(move |app| build_menu(app, menu_shell.menu_lang()));
    let app = builder
        .on_menu_event(|app, event| on_menu(app, event.id().as_ref()))
        .invoke_handler(tauri::generate_handler![
            desktop_retry,
            desktop_open_logs,
            desktop_open_download,
            // 主窗口页面报来界面语言：原生菜单跟着切（capabilities/remote.json 放行）
            desktop_report_locale,
            // 桌宠页命令（capabilities/pet.json 只授予 pet 窗口；主窗口、启动页都调不了）
            pet::pet_set_passthrough,
            pet::pet_get_layout,
            pet::pet_move_to,
            pet::pet_drag_end,
            pet::pet_set_size,
            pet::pet_popup_menu,
            pet::pet_show_main,
            pet::pet_hide_main,
            pet::pet_quit
        ])
        .setup(|app| {
            let shell = app.state::<ShellState>().inner().clone();
            create_main_window(app.handle(), &shell)?;
            install_appearance(app.handle(), &shell);
            // 显示器插拔 / 改分辨率：重新对齐指令操作覆盖层窗口（主线程注册通知观察者）
            overlay::observe_monitor_changes(&shell, app.handle());
            let gen = lock(&shell.inner).generation;
            let handle = app.handle().clone();
            thread::spawn(move || shell.start(&handle, gen));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("构建 CPM-o Desktop 桌面壳失败");

    app.run(move |handle, event| match event {
        // 关最后一个窗口 / ⌘Q / 本机服务就绪后正常退出（app.exit(0)）都会走到这里
        RunEvent::ExitRequested { .. } => {
            if let Some(w) = handle.get_webview_window(MAIN) {
                let _ = w.hide();
            }
            pet::hide_for_exit(&shell, handle);
            overlay::hide_for_exit(handle);
            shell.shutdown("退出请求");
        }
        RunEvent::Exit => shell.shutdown("事件循环结束"),
        // 点程序坞图标：窗口最小化/隐藏着时把它拿回来（macOS 惯例）
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => {
            if let Some(w) = handle.get_webview_window(MAIN) {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_verbatim_back_to_plain_paths() {
        assert_eq!(strip_verbatim(PathBuf::from(r"\\?\C:\Users\a\cpm-node.exe")), PathBuf::from(r"C:\Users\a\cpm-node.exe"));
        assert_eq!(strip_verbatim(PathBuf::from(r"\\?\UNC\srv\share\app")), PathBuf::from(r"\\srv\share\app"));
        // 不是盘符 / UNC 的逐字路径（设备命名空间等）原样留着
        assert_eq!(strip_verbatim(PathBuf::from(r"\\?\GLOBALROOT\Device\x")), PathBuf::from(r"\\?\GLOBALROOT\Device\x"));
        assert_eq!(strip_verbatim(PathBuf::from("/opt/cpmo-desktop")), PathBuf::from("/opt/cpmo-desktop"));
    }

    #[test]
    fn splash_url_is_recognized() {
        assert!(is_splash(&splash_url()));
        assert!(!is_splash(&Url::parse("http://127.0.0.1:43210/chat").unwrap()));
        assert!(!is_splash(&Url::parse("http://localhost:43210/").unwrap()));
    }

    /// .deb 的 `/usr/bin/cpmo-desktop` 软链：解开软链后按真实位置找 cpm-node / resources/app。
    #[cfg(all(unix, not(target_os = "macos")))]
    #[test]
    fn layout_follows_symlinked_exe() {
        let base = env::temp_dir().join(format!("cpmo-layout-{}", std::process::id()));
        let root = base.join("opt").join("cpmo-desktop");
        let bin = base.join("usr").join("bin");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&bin).unwrap();
        fs::write(root.join("cpm-harness"), b"").unwrap();
        std::os::unix::fs::symlink(root.join("cpm-harness"), bin.join("cpmo-desktop")).unwrap();
        let exe = absolute(bin.join("cpmo-desktop"));
        let (node, payload, app) = bundled_layout(&exe);
        let real_root = root.canonicalize().unwrap();
        let _ = fs::remove_dir_all(&base);
        assert_eq!(node, real_root.join("cpm-node"));
        assert_eq!(payload, real_root.join("resources").join("app"));
        assert_eq!(app, Some(real_root));
    }
}
