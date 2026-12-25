//! 单实例守卫：同一台机器上同一份数据只跑一个壳进程（issue #10「App 能同时跑两个」）。
//!
//! 双开的坏处不止多一个窗口：两个壳各拉一个本机服务，端口 / 数据目录互相踩，desktop.log
//! 还会被两边抢着轮转。所以守卫必须是 main 的第一步——先于 `Shell::new(Paths::resolve())`
//! （它开日志、读桌宠状态，往后再拉起本机服务）；第二个实例什么都不该碰，直接退出码 0。
//!
//! - Unix：flock `<数据目录>/desktop.lock`（libc，本就是依赖；std 的 `File::try_lock` 要更新的
//!   工具链，用了会破坏 Cargo.toml 钉的 rust-version）。锁文件放在数据目录（解析规则与
//!   `Paths::resolve` 一致：`CPMO_HOME` / 旧名 `CPM_HARNESS_HOME` / `~/.cpm-harness`）：
//!   跟着用户走，不进会被升级删掉的安装目录，也不同用户互不干扰。
//! - Windows：命名互斥体 `Local\cn.modelbest.cpm-harness`（键 = tauri.conf.json 的 identifier，
//!   与「已安装的应用」卸载项同一 app id；`Local\` = 每用户一份，与每用户安装一致）。
//!   检测到已有实例时尽力把已有主窗口带到前台（FindWindowW 按标题 + ShowWindow + SetForegroundWindow），
//!   失败一律忽略——不能因为前台化失败就把用户晾在没反应的第二次双击上。
//!
//! 拿不到锁如果不是「已有实例」（建目录 / 开文件失败），就放行启动：守卫 fail-open，
//! 一把锁的故障不该挡住 App。锁随进程退出自动释放（句柄关闭 / flock 的 fd 关闭），无需显式解锁。

/// 单实例守卫：持有它 = 持有锁。main 里把它放到底（进程退出才释放）；drop 也会释放。
pub struct InstanceGuard {
    /// 锁本体：只持有不读取（带 _ 即此意），锁随这个字段 drop 而释放。
    _guard: imp::Guard,
}

/// 拿单实例锁，main 的第一步：
/// - `Some(guard)` = 本进程持有（含 fail-open：锁本身出问题时照常启动），守卫活着锁就在；
/// - `None` = 已有实例在跑（Windows 上已经顺手试着把它的主窗口带到前台）——调用方立即以 0 退出，
///   对用户就是「第二次双击只是把已开的窗口点出来」。
pub fn acquire() -> Option<InstanceGuard> {
    imp::acquire().map(|guard| InstanceGuard { _guard: guard })
}

/// 锁所在的用户目录，与 `Paths::resolve` 同一规则：`CPMO_HOME`，其次旧名 `CPM_HARNESS_HOME`
/// （外部脚本还在设它），都没设时 `~/.cpm-harness`（Windows 的 ~ 是 %USERPROFILE%，见 main.rs user_home）。
#[cfg(unix)]
fn guard_home() -> std::path::PathBuf {
    crate::env_path("CPMO_HOME")
        .or_else(|| crate::env_path("CPM_HARNESS_HOME"))
        .unwrap_or_else(|| crate::user_home().join(".cpm-harness"))
}

#[cfg(unix)]
mod imp {
    use std::fs::{self, OpenOptions};
    use std::io;
    use std::os::unix::io::AsRawFd;
    use std::path::PathBuf;

    use super::guard_home;

    /// 锁文件名：数据目录根下的 `desktop.lock`（不进 logs/：那是要被「打开日志」按钮翻的东西）。
    const LOCK_FILE: &str = "desktop.lock";

    /// 持有锁文件即持有锁（flock 随打开的文件描述走，drop 关 fd = 释放）。
    /// None = fail-open（锁建不起来时也放行启动，见模块注释）。
    pub struct Guard {
        _file: Option<fs::File>,
    }

    pub fn acquire() -> Option<Guard> {
        let home: PathBuf = guard_home();
        if let Err(e) = fs::create_dir_all(&home) {
            return Some(fail_open(&home, &e));
        }
        let path = home.join(LOCK_FILE);
        // 只做 flock 的载体，不写内容：append 免得万一谁往里写了东西被清掉
        let file = match OpenOptions::new().create(true).append(true).open(&path) {
            Ok(f) => f,
            Err(e) => return Some(fail_open(&path, &e)),
        };
        // flock 按「打开的文件描述」记账：已有实例（或本进程另开一次）持有时，LOCK_NB 立即失败
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc == 0 {
            return Some(Guard { _file: Some(file) });
        }
        let e = io::Error::last_os_error();
        if e.raw_os_error() == Some(libc::EWOULDBLOCK) {
            return None; // 已有实例
        }
        // 别的 errno（NFS 之类不支持 flock 的文件系统）：照常启动
        Some(fail_open(&path, &e))
    }

    /// 单实例锁出问题时放行启动（fail-open）：只在 stderr 记一行——
    /// 此时日志文件还不能碰，它属于第一个实例。
    fn fail_open(what: &std::path::Path, e: &io::Error) -> Guard {
        eprintln!("单实例：{} 出错（{e}），跳过单实例检查", what.display());
        Guard { _file: None }
    }
}

#[cfg(windows)]
mod imp {
    use std::io;

    use windows_sys::Win32::Foundation::ERROR_ALREADY_EXISTS;
    use windows_sys::Win32::System::Threading::CreateMutexW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        FindWindowW, SetForegroundWindow, ShowWindow, SW_RESTORE,
    };

    /// 命名互斥体。键钉在 app id `cn.modelbest.cpm-harness` 上（tauri.conf.json 的 identifier /
    /// Windows 卸载项的固定键，换版本不变）；`Local\` 前缀 = 当前用户会话一份，与每用户安装一致。
    const MUTEX_NAME: &str = "Local\\cn.modelbest.cpm-harness";
    /// 已有实例主窗口的标题（tauri.conf.json windows[0].title）。
    /// 只按标题找、不按窗口类找：tao 的窗口类 "Window Class" 为所有 tao / egui 应用共用，
    /// 按类找会把无关应用带到前台。前端不设 document.title（全库检索过），标题匹配可靠。
    const MAIN_TITLE: &str = "CPM-o Desktop";

    /// 持有互斥体句柄即持有锁。故意不 CloseHandle：句柄一关命名互斥体就没了，
    /// 单实例保证随之消失；进程退出系统自会回收，Guard 也不实现 Drop。
    pub struct Guard {
        _mutex: windows_sys::Win32::Foundation::HANDLE,
    }

    pub fn acquire() -> Option<Guard> {
        let name = wide(MUTEX_NAME);
        // SAFETY：互斥体名是 null 结尾的 UTF-16；安全属性 null = 句柄不继承（单实例锁不需要给子进程）
        let mutex = unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) };
        if mutex.is_null() {
            // fail-open：建不了互斥体（句柄耗尽之类）不挡启动；此刻日志文件属于第一个实例，只记 stderr
            eprintln!("单实例：建不了互斥体 {MUTEX_NAME}（{}），跳过单实例检查", io::Error::last_os_error());
            return Some(Guard { _mutex: std::ptr::null_mut() });
        }
        if io::Error::last_os_error().raw_os_error() == Some(ERROR_ALREADY_EXISTS as i32) {
            bring_main_to_front();
            return None; // 已有实例
        }
        Some(Guard { _mutex: mutex })
    }

    /// 把已有实例的主窗口带到前台：还原（最小化 / 最大化都回到正常）+ 前置。
    /// 找不到窗口、API 失败一律忽略：带不到前台顶多「没反应」，不能因此挡住退出或报错给用户。
    fn bring_main_to_front() {
        let title = wide(MAIN_TITLE);
        // SAFETY：标题是 null 结尾的 UTF-16；类名传 null = 任意类、按标题精确匹配（见 MAIN_TITLE 注释）
        let hwnd = unsafe { FindWindowW(std::ptr::null(), title.as_ptr()) };
        if hwnd.is_null() {
            return;
        }
        // SAFETY：hwnd 是 FindWindowW 刚返回的窗口句柄
        unsafe {
            ShowWindow(hwnd, SW_RESTORE);
            SetForegroundWindow(hwnd);
        }
    }

    /// null 结尾的 UTF-16（Windows API 的字符串参数形状）。
    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;

    /// 两个测试都要临时改 CPMO_HOME / CPM_HARNESS_HOME，串行做（cargo test 并行跑测试），
    /// 免得互相把对方的环境变量当输入。
    static ENV: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// guard_home 的解析规则与 Paths::resolve 一致：CPMO_HOME 优先于旧名 CPM_HARNESS_HOME，
    /// 都没设时落到 `~/.cpm-harness`（不真建目录，只验路径形状）。guard_home 只在 Unix 用（Windows 走命名互斥体）。
    #[cfg(unix)]
    #[test]
    fn guard_home_matches_paths_rules() {
        let _env = ENV.lock().unwrap_or_else(|e| e.into_inner());
        let restore = (env::var_os("CPMO_HOME"), env::var_os("CPM_HARNESS_HOME"));
        let put = |k: &str, v: Option<std::ffi::OsString>| match v {
            Some(v) => env::set_var(k, v),
            None => env::remove_var(k),
        };
        env::remove_var("CPMO_HOME");
        env::remove_var("CPM_HARNESS_HOME");
        assert!(guard_home().ends_with(".cpm-harness"), "没设环境变量时应落到 ~/.cpm-harness");
        let tmp = env::temp_dir().join(format!("cpmo-instance-guard-{}", std::process::id()));
        env::set_var("CPM_HARNESS_HOME", &tmp);
        assert_eq!(guard_home(), tmp, "旧名 CPM_HARNESS_HOME 仍要识别");
        env::set_var("CPMO_HOME", tmp.join("new"));
        assert_eq!(guard_home(), tmp.join("new"), "CPMO_HOME 优先于 CPM_HARNESS_HOME");
        put("CPMO_HOME", restore.0);
        put("CPM_HARNESS_HOME", restore.1);
    }

    /// flock 按「打开的文件描述」记账：同一进程第二次 acquire 也拿不到（跨进程同理）——
    /// main 据此把第二个实例按退出码 0 收掉。锁落在临时 home 里，不碰真实数据目录。
    #[cfg(unix)]
    #[test]
    fn second_acquire_reports_taken() {
        let _env = ENV.lock().unwrap_or_else(|e| e.into_inner());
        let old = env::var_os("CPMO_HOME");
        let tmp = env::temp_dir().join(format!("cpmo-instance-guard-{}", std::process::id()));
        env::set_var("CPMO_HOME", &tmp);
        let first = acquire().expect("第一个 acquire 应当拿到锁");
        assert!(acquire().is_none(), "第二个 acquire 应当报告已有实例");
        drop(first); // 守卫 drop = 释放；进程退出走的也是同一条路
        assert!(acquire().is_some(), "释放之后应当能重新拿到");
        let _ = std::fs::remove_dir_all(&tmp);
        match old {
            Some(v) => env::set_var("CPMO_HOME", v),
            None => env::remove_var("CPMO_HOME"),
        }
    }
}
