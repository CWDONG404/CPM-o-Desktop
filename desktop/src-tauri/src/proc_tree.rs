//! sidecar 进程树的「强杀」（`stop_child` 宽限期过了之后那一步）。
//!
//! - Unix（macOS / Linux）：sidecar 拉起时就放进独立进程组（main.rs `process_group(0)`），强杀 = `killpg(SIGKILL)`，
//!   连它拉起的子进程一起带走；这里的 adopt / release 什么都不做。
//! - Windows：没有进程组可杀。拉起后把 sidecar 放进一个专属 Job Object，强杀 = `TerminateJobObject`，
//!   Job 里的整棵进程树（sidecar 拉起的 MCP、工具进程……子进程默认继承 Job）一起结束；Job 建不起来时退回
//!   `taskkill /T /F /PID`（按父子关系找，中间一环已退出的孙进程找不到）。
//!
//! Windows 的 Job 设了 `KILL_ON_JOB_CLOSE`：壳被强杀 / 崩溃时 Job 句柄随壳进程关闭，系统把 sidecar 整棵树收掉
//! （stdin EOF 让 sidecar 自行退出之外的又一道保险）。但 sidecar 用 detached 起的东西在 Windows 上同样在 Job 里——
//! 打开外链时 rundll32 新起的浏览器、explorer 打开的安装包之类，Unix 上它们在别的进程组 / 会话里、不受影响，
//! Windows 上也不该因为 App 正常退出就被带走。所以 sidecar **自己退出**（正常收尾在宽限期内退出、就绪后退出 / 崩溃）时，
//! 先撤掉 `KILL_ON_JOB_CLOSE` 再关句柄（`release`）；只有强杀时才 `TerminateJobObject`。
//! 另设 `BREAKAWAY_OK`：显式带 `CREATE_BREAKAWAY_FROM_JOB` 创建的进程可以脱离 Job（Node 的 spawn 不会带这个标志）。
//!
//! 拉起与入 Job 之间有一个很短的窗口：这期间 sidecar 若已拉起子进程，那个子进程不在 Job 里。Node 启动到能拉子进程
//! 至少要几十毫秒，入 Job 在 spawn 返回后立即做，实际碰不到；不为它改成「挂起创建再恢复主线程」（std 的 Child 拿不到线程句柄）。

use std::process::Child;

/// 拉起后立即调用：Windows 把 sidecar 放进专属 Job；Unix 什么都不做（进程组在 spawn 时已建）。
/// 失败只影响强杀时能不能连子进程一起带走，调用方记日志后照常继续。
pub fn adopt(child: &Child) -> Result<(), String> {
    imp::adopt(child)
}

/// sidecar 自己退出了（收尸之后）：Windows 撤掉 KILL_ON_JOB_CLOSE 再关 Job 句柄，它 detached 起的进程不跟着走；Unix 什么都不做。
pub fn release(pid: u32) {
    imp::release(pid)
}

/// 宽限期过了还没退出：强杀整棵进程树。返回要记进日志的补充说明（Unix 没有）。
/// 调用方随后照旧 `child.kill()` + `child.wait()` 收尸。
pub fn kill_tree(pid: u32) -> Option<String> {
    imp::kill_tree(pid)
}

#[cfg(unix)]
mod imp {
    use std::process::Child;

    pub fn adopt(_child: &Child) -> Result<(), String> {
        Ok(())
    }

    pub fn release(_pid: u32) {}

    pub fn kill_tree(pid: u32) -> Option<String> {
        // SAFETY: 向 sidecar 的进程组（pgid = sidecar pid，spawn 时 process_group(0) 建的）发 SIGKILL
        unsafe {
            libc::killpg(pid as libc::pid_t, libc::SIGKILL);
        }
        None
    }
}

#[cfg(windows)]
mod imp {
    use std::collections::HashMap;
    use std::io;
    use std::os::windows::io::AsRawHandle;
    use std::os::windows::process::CommandExt as _;
    use std::process::{Child, Command, Stdio};
    use std::sync::{Mutex, OnceLock};

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_BREAKAWAY_OK,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    /// Job 句柄（drop 即 CloseHandle）。
    struct Job(HANDLE);

    // SAFETY: 内核对象句柄可以在任意线程使用 / 关闭
    unsafe impl Send for Job {}

    impl Drop for Job {
        fn drop(&mut self) {
            // SAFETY: self.0 是 CreateJobObjectW 返回的有效句柄，只在这里关一次
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    /// sidecar pid → 它的 Job。收尸前 pid 不会被复用（Child 还持有进程句柄）。
    fn jobs() -> &'static Mutex<HashMap<u32, Job>> {
        static JOBS: OnceLock<Mutex<HashMap<u32, Job>>> = OnceLock::new();
        JOBS.get_or_init(|| Mutex::new(HashMap::new()))
    }

    fn take(pid: u32) -> Option<Job> {
        jobs().lock().unwrap_or_else(|e| e.into_inner()).remove(&pid)
    }

    fn set_limits(job: &Job, flags: u32) -> io::Result<()> {
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = flags;
        // SAFETY: info 是完整初始化的 JOBOBJECT_EXTENDED_LIMIT_INFORMATION，长度与信息类匹配
        let ok = unsafe {
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if ok == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    }

    pub fn adopt(child: &Child) -> Result<(), String> {
        // SAFETY: 匿名 Job、默认安全描述符
        let raw = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if raw.is_null() {
            return Err(format!("建 Job 失败：{}", io::Error::last_os_error()));
        }
        let job = Job(raw);
        set_limits(&job, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK)
            .map_err(|e| format!("设置 Job 限制失败：{e}"))?;
        // SAFETY: child 的进程句柄在 Child 存活期间有效
        let ok = unsafe { AssignProcessToJobObject(job.0, child.as_raw_handle() as HANDLE) };
        if ok == 0 {
            return Err(format!("把本机服务放进 Job 失败：{}", io::Error::last_os_error()));
        }
        jobs().lock().unwrap_or_else(|e| e.into_inner()).insert(child.id(), job);
        Ok(())
    }

    pub fn release(pid: u32) {
        if let Some(job) = take(pid) {
            // 撤掉 KILL_ON_JOB_CLOSE 再关句柄：sidecar 已经自己退出，它 detached 起的进程（浏览器、安装包……）留着
            let _ = set_limits(&job, JOB_OBJECT_LIMIT_BREAKAWAY_OK);
        }
    }

    pub fn kill_tree(pid: u32) -> Option<String> {
        if let Some(job) = take(pid) {
            // SAFETY: job 是有效的 Job 句柄
            if unsafe { TerminateJobObject(job.0, 1) } != 0 {
                return Some(format!("已结束本机服务 pid={pid} 所在 Job 里的整棵进程树"));
            }
            let e = io::Error::last_os_error();
            return Some(format!("结束 Job 失败（{e}），{}", taskkill(pid)));
        }
        Some(format!("本机服务不在 Job 里，{}", taskkill(pid)))
    }

    /// `taskkill /T /F /PID <pid>`：按父子关系结束进程树（壳是 GUI 进程，taskkill 是控制台程序，不开窗口）。
    fn taskkill(pid: u32) -> String {
        let status = Command::new("taskkill")
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        match status {
            Ok(st) => format!("改用 taskkill /T /F 结束进程树（{st}）"),
            Err(e) => format!("taskkill 也起不来（{e}），只能结束本机服务自己"),
        }
    }
}
