//! 原生菜单文案的极小 i18n（zh / en）。
//!
//! - 壳里的原生菜单（macOS App 级菜单栏、Windows / Linux 主窗口菜单栏、桌宠右键菜单）的文案都在
//!   main.rs build_menu 与 pet.rs popup_menu 里，原来只有中文；这里给它们一张两语字符串表。
//! - 语言只有 `Lang::Zh` / `Lang::En` 两档：界面语言以 `zh` 开头（zh-CN / zh-Hant / zh_TW…）都算中文，
//!   其余先一律回落英文（法语 / 俄语等界面语言包以后要跟进再扩表）。
//! - 语言怎么定：启动时按系统语言猜一个缺省（见 `detect_os_lang`），主窗口页面加载后把界面语言
//!   报过来（main.rs 的 `desktop_report_locale` 命令）覆盖并重建菜单栏——界面里切语言，菜单立刻跟着切。
//! - 菜单项 id 一律不变（契约 docs/desktop-pet.md §5），换语言只换 label。

use std::env;
#[cfg(target_os = "macos")]
use std::process::Command;

/// 菜单语言。先只分中文 / 英文两档（其余语言回落英文，见模块注释）。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Lang {
    Zh,
    En,
}

impl Lang {
    /// 日志里显示的名字。
    pub fn name(self) -> &'static str {
        match self {
            Lang::Zh => "zh",
            Lang::En => "en",
        }
    }
}

/// 界面语言码（如 `zh-CN` / `en` / `pt-BR`）→ 菜单语言：`zh` 开头 → 中文，其余 → 英文。
/// 只看主语言子标签，区域 / 修饰（`zh-Hant-TW` / `zh_CN.UTF-8`）与大小写都不影响。
pub fn from_locale(locale: &str) -> Lang {
    let head = locale
        .trim()
        .split(['.', '_', '-', '@'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if head == "zh" { Lang::Zh } else { Lang::En }
}

/// 启动时的系统语言探测（页面把界面语言报来之前的缺省；探测不到按英文）。
/// - Linux：桌面会话里 `LC_ALL` / `LC_MESSAGES` / `LANG` 基本都有；
/// - macOS：从终端启动时环境变量在；从 Finder / 程序坞启动没有 → 再读一次
///   `defaults read -g AppleLanguages`（系统的语言偏好列表，取第一项）；
/// - Windows：GUI 进程没有 LANG，用 `GetUserDefaultUILanguage`（主语言 0x04 = 中文）。
///
/// 不引新 crate；`defaults` 查不到 / 读不懂就回落英文，等页面来报准确值。
pub fn detect_os_lang() -> Lang {
    for key in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Ok(value) = env::var(key) {
            if !value.is_empty() {
                return from_locale(&value);
            }
        }
    }
    #[cfg(target_os = "macos")]
    if let Some(lang) = macos_preferred_lang() {
        return lang;
    }
    #[cfg(windows)]
    {
        let langid = unsafe { windows_sys::Win32::Globalization::GetUserDefaultUILanguage() };
        // 主语言 ID（低 10 位）：0x04 = 中文（zh-*）
        if langid & 0x3FF == 0x04 {
            return Lang::Zh;
        }
    }
    Lang::En
}

/// macOS：`defaults read -g AppleLanguages` 的第一项（形如 `("zh-Hans-CN", "en-US")` → `zh-Hans-CN`）。
/// 只在启动时读一次，慢几十毫秒可接受；查不到 / 输出读不懂 → None。
#[cfg(target_os = "macos")]
fn macos_preferred_lang() -> Option<Lang> {
    let output = Command::new("defaults").args(["read", "-g", "AppleLanguages"]).output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let first = text.lines().map(str::trim).find(|line| line.starts_with('"'))?;
    Some(from_locale(first.trim_matches('"')))
}

/// 全部菜单文案（两个平台变体 + 桌宠右键菜单共用一张表；键 = 菜单项语义，id 不在这里）。
/// 字段按平台拆着用：macOS 变体用编辑 / 服务 / 缩放那批，Windows / Linux 变体用文件 / 帮助 /
/// 最大化那批，桌宠右键菜单用 role / size / pin 那批——单平台上总有一批字段没人读，属预期。
#[allow(dead_code)]
pub struct Texts {
    // ── macOS 应用菜单（app 子菜单）──
    pub about: &'static str,
    pub check_update: &'static str,
    pub services: &'static str,
    pub hide_app: &'static str,
    pub hide_others: &'static str,
    pub show_all: &'static str,
    /// macOS 应用菜单 / 桌宠右键菜单的「退出」（macOS 惯例 Quit）。
    pub quit_app: &'static str,
    /// Windows / Linux「文件」菜单的「退出」（平台惯例 Exit）。
    pub quit_file: &'static str,

    // ── 菜单标题 ──
    pub edit_menu: &'static str,
    pub view_menu: &'static str,
    pub window_menu: &'static str,
    pub file_menu: &'static str,
    pub help_menu: &'static str,

    // ── macOS「编辑」（WKWebView 的 ⌘C/⌘V/⌘A 靠这些分发到第一响应者）──
    pub undo: &'static str,
    pub redo: &'static str,
    pub cut: &'static str,
    pub copy: &'static str,
    pub paste: &'static str,
    pub select_all: &'static str,

    // ──「视图」──
    pub reload: &'static str,
    pub open_browser: &'static str,
    pub open_data: &'static str,
    pub open_logs: &'static str,
    /// macOS 预定义全屏项（系统惯例「进入全屏幕」）。
    pub fullscreen_mac: &'static str,
    /// Windows / Linux 自定义全屏项。
    pub fullscreen: &'static str,

    // ──「窗口」──
    pub minimize: &'static str,
    /// macOS 预定义「缩放」（Zoom）。
    pub zoom: &'static str,
    pub maximize_restore: &'static str,
    pub close_window: &'static str,
    pub show_pet: &'static str,
    pub hide_pet: &'static str,
    /// 菜单栏「窗口」里的（带注解）；桌宠右键菜单里的是 hide_main（不带注解）。
    pub hide_main_bar: &'static str,

    // ── 桌宠右键菜单（pet.rs popup_menu；id 见契约 §5）──
    pub roles_menu: &'static str,
    pub size_menu: &'static str,
    pub size_s: &'static str,
    pub size_m: &'static str,
    pub size_l: &'static str,
    pub size_xl: &'static str,
    pub pin_menu: &'static str,
    pub pin_always_on_top: &'static str,
    pub pin_desktop: &'static str,
    pub end_conversation: &'static str,
    pub start_conversation: &'static str,
    pub interrupt: &'static str,
    pub unmute: &'static str,
    pub mute: &'static str,
    pub hide_main: &'static str,
    pub show_main: &'static str,
    pub open_chat: &'static str,
    pub mode_menu: &'static str,
    pub mode_duplex: &'static str,
    pub mode_cua: &'static str,
    pub pet_settings: &'static str,
}

impl Texts {
    /// 「大小」子菜单按档位（70 / 100 / 140 / 200）取文案；别的值按最大档（nearest_scale 只会落在四档里）。
    pub fn size(&self, step: u32) -> &'static str {
        match step {
            70 => self.size_s,
            100 => self.size_m,
            140 => self.size_l,
            _ => self.size_xl,
        }
    }
}

/// 中文（与原来的写死文案一字不差）。
pub const ZH: Texts = Texts {
    about: "关于 CPM-o Desktop",
    check_update: "检查更新…",
    services: "服务",
    hide_app: "隐藏 CPM-o Desktop",
    hide_others: "隐藏其他",
    show_all: "全部显示",
    quit_app: "退出 CPM-o Desktop",
    quit_file: "退出 CPM-o Desktop",

    edit_menu: "编辑",
    view_menu: "视图",
    window_menu: "窗口",
    file_menu: "文件",
    help_menu: "帮助",

    undo: "撤销",
    redo: "重做",
    cut: "剪切",
    copy: "复制",
    paste: "粘贴",
    select_all: "全选",

    reload: "重新加载",
    open_browser: "在浏览器中打开",
    open_data: "打开数据目录",
    open_logs: "打开日志",
    fullscreen_mac: "进入全屏幕",
    fullscreen: "全屏",

    minimize: "最小化",
    zoom: "缩放",
    maximize_restore: "最大化 / 还原",
    close_window: "关闭窗口",
    show_pet: "显示桌宠",
    hide_pet: "隐藏桌宠",
    hide_main_bar: "隐藏主面板（只留桌宠）",

    roles_menu: "角色",
    size_menu: "大小",
    size_s: "小",
    size_m: "中",
    size_l: "大",
    size_xl: "特大",
    pin_menu: "置顶",
    pin_always_on_top: "始终置顶",
    pin_desktop: "普通层级",
    end_conversation: "结束对话",
    start_conversation: "开始对话",
    interrupt: "打断",
    unmute: "取消静音",
    mute: "静音麦克风",
    hide_main: "隐藏主面板",
    show_main: "显示主面板",
    open_chat: "打开对话页",
    mode_menu: "模式",
    mode_duplex: "语音对话",
    mode_cua: "指令操作",
    pet_settings: "桌宠设置…",
};

/// 英文（其余界面语言先回落到这里）。
pub const EN: Texts = Texts {
    about: "About CPM-o Desktop",
    check_update: "Check for Updates…",
    services: "Services",
    hide_app: "Hide CPM-o Desktop",
    hide_others: "Hide Others",
    show_all: "Show All",
    quit_app: "Quit CPM-o Desktop",
    quit_file: "Exit CPM-o Desktop",

    edit_menu: "Edit",
    view_menu: "View",
    window_menu: "Window",
    file_menu: "File",
    help_menu: "Help",

    undo: "Undo",
    redo: "Redo",
    cut: "Cut",
    copy: "Copy",
    paste: "Paste",
    select_all: "Select All",

    reload: "Reload",
    open_browser: "Open in Browser",
    open_data: "Open Data Folder",
    open_logs: "Open Logs",
    fullscreen_mac: "Enter Full Screen",
    fullscreen: "Full Screen",

    minimize: "Minimize",
    zoom: "Zoom",
    maximize_restore: "Maximize / Restore",
    close_window: "Close Window",
    show_pet: "Show Pet",
    hide_pet: "Hide Pet",
    hide_main_bar: "Hide Main Panel (Pet Only)",

    roles_menu: "Character",
    size_menu: "Size",
    size_s: "Small",
    size_m: "Medium",
    size_l: "Large",
    size_xl: "Extra Large",
    pin_menu: "Pin",
    pin_always_on_top: "Always on Top",
    pin_desktop: "Normal Level",
    end_conversation: "End Conversation",
    start_conversation: "Start Conversation",
    interrupt: "Interrupt",
    unmute: "Unmute",
    mute: "Mute Microphone",
    hide_main: "Hide Main Panel",
    show_main: "Show Main Panel",
    open_chat: "Open Chat",
    mode_menu: "Mode",
    mode_duplex: "Voice Conversation",
    mode_cua: "Command Control",
    pet_settings: "Pet Settings…",
};

/// 按语言取整张表。
pub fn texts(lang: Lang) -> &'static Texts {
    match lang {
        Lang::Zh => &ZH,
        Lang::En => &EN,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locale_tags_map_by_primary_subtag() {
        assert_eq!(from_locale("zh-CN"), Lang::Zh);
        assert_eq!(from_locale("zh"), Lang::Zh);
        assert_eq!(from_locale("zh-Hant-TW"), Lang::Zh);
        assert_eq!(from_locale("zh_CN.UTF-8"), Lang::Zh);
        assert_eq!(from_locale("ZH"), Lang::Zh);
        assert_eq!(from_locale("en"), Lang::En);
        assert_eq!(from_locale("en-US"), Lang::En);
        assert_eq!(from_locale("fr"), Lang::En);
        assert_eq!(from_locale("pt-BR"), Lang::En);
        assert_eq!(from_locale(""), Lang::En);
        assert_eq!(from_locale("  zh-CN "), Lang::Zh);
    }

    /// 中文表与英文表结构一致（两表都该是全量；漏一项编译期就红了，这里防手滑改错值）。
    #[test]
    fn zh_and_en_tables_cover_the_same_items() {
        // 各取一个代表键：两侧都不能是空串，且互不相等（中文表 = 原来的写死文案）
        let checks = [
            (ZH.about, EN.about),
            (ZH.quit_app, EN.quit_app),
            (ZH.edit_menu, EN.edit_menu),
            (ZH.select_all, EN.select_all),
            (ZH.fullscreen, EN.fullscreen),
            (ZH.maximize_restore, EN.maximize_restore),
            (ZH.hide_main_bar, EN.hide_main_bar),
            (ZH.roles_menu, EN.roles_menu),
            (ZH.size_xl, EN.size_xl),
            (ZH.mode_cua, EN.mode_cua),
            (ZH.pet_settings, EN.pet_settings),
        ];
        for (zh, en) in checks {
            assert!(!zh.is_empty() && !en.is_empty());
            assert_ne!(zh, en);
        }
        assert_eq!(ZH.size(70), "小");
        assert_eq!(ZH.size(100), "中");
        assert_eq!(ZH.size(140), "大");
        assert_eq!(ZH.size(200), "特大");
        assert_eq!(EN.size(200), "Extra Large");
        assert_eq!(texts(Lang::Zh).hide_pet, "隐藏桌宠");
        assert_eq!(texts(Lang::En).hide_pet, "Hide Pet");
    }

    /// 中文表就是原来写死在 build_menu / popup_menu 里的那些字（防换语言时中文被顺手改掉）。
    #[test]
    fn zh_table_matches_the_original_labels() {
        assert_eq!(ZH.hide_app, "隐藏 CPM-o Desktop");
        assert_eq!(ZH.fullscreen_mac, "进入全屏幕");
        assert_eq!(ZH.open_data, "打开数据目录");
        assert_eq!(ZH.mute, "静音麦克风");
        assert_eq!(ZH.unmute, "取消静音");
        assert_eq!(ZH.end_conversation, "结束对话");
        assert_eq!(ZH.start_conversation, "开始对话");
        assert_eq!(ZH.show_main, "显示主面板");
        assert_eq!(ZH.open_chat, "打开对话页");
        assert_eq!(ZH.pin_always_on_top, "始终置顶");
        assert_eq!(ZH.pin_desktop, "普通层级");
        assert_eq!(ZH.mode_duplex, "语音对话");
        assert_eq!(ZH.quit_file, "退出 CPM-o Desktop");
    }
}
