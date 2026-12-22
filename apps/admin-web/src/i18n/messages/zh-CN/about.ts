/**
 * 「about」面文案（zh-CN 基准）：设置 › 关于与更新（版本卡 / 更新卡（含桌面更新流程全部提示、按钮与错误）/ 在浏览器中打开卡）；
 * version.commit / builtAt / node / channel / platform 也给「开发者 › 构建信息」用，locations.* 给「数据与隐私 › 数据位置 / 导出配置」用（10-16 从关于页搬走）。
 * 键名按 卡片.用途 命名，带参数写函数；其它语言文件结构必须与之一致（TS 类型强制）。
 */
import type { HostOs } from '../../../desktop/platform';

export const about = {
  /** 应用信息加载失败时 LoadError 的主语。 */
  loadTitle: '应用信息',
  version: {
    title: '版本',
    desktopTag: '桌面客户端',
    sourceTag: '源码运行',
    commit: '提交',
    builtAt: '构建时间',
    node: 'Node',
    channel: '渠道',
    platform: '平台',
    help: '帮助',
    productHome: '产品首页与下载',
    userGuide: '使用文档',
  },
  locations: {
    title: '数据位置',
    /** 数据位置块的说明（进解释面板）。 */
    intro: '会话库、录音与存档都在数据目录下；配置文件里写了的项优先于设置页。桌面客户端可直接在文件管理器中显示，浏览器里可复制路径。',
    dataDir: '数据目录',
    configFile: '配置文件',
    logFile: '日志',
    home: '家目录',
    exists: '已存在',
    notCreated: '尚未创建',
    copyPath: '复制路径',
    copyFailed: '复制失败：没有剪贴板权限',
    /** 配置文件一行的补充说明（进解释面板，跟在路径后面）。 */
    configHint: '配置文件里写了的项优先于设置页、在设置里只读；改文件后重启生效。',
    exportTitle: '导出配置',
    exportConfig: '当前配置（已脱敏）',
    exportDownload: '下载',
    exportHint: '导出的配置只含改动过的项，密钥一律抹掉，可直接当作配置文件模板；放到上面的配置文件路径后重启生效。',
  },
  update: {
    title: '更新',
    check: '检查更新',
    /** 这个部署没有配置更新源（/app/info.updateBase 为空串）：不出「检查更新」按钮，说明一句为什么。 */
    noSource: '这个版本没有配置更新源，查不了更新；新版本请到你获取本程序的地方下载。',
    checkFailed: '检查更新失败',
    checking: '正在检查…',
    sourceUnreachable: '没能连上更新源',
    /** `更新源暂无发布版本（当前 1.2.3）。` */
    noRelease: (current: string): string => `更新源暂无发布版本（当前 ${current}）。`,
    upToDate: '✓ 已是最新版本',
    /** 括号里的最新发布信息：`（最新发布 1.2.3，2026-09-01）`；date 为空时不带日期。 */
    latestRelease: (version: string, date: string): string => `（最新发布 ${version}${date !== '' ? `，${date}` : ''}）`,
    newVersion: '新版本',
    current: (version: string): string => `当前 ${version}`,
    publishedAt: (time: string): string => `发布于 ${time}`,
    lastChecked: (time: string): string => `上次检查 ${time}`,
    sourceRunHint: '当前是源码运行：git pull 后重新构建（pnpm -r build）即可更新；桌面客户端会在有新版本时自动提示。',
    verifying: '正在校验安装包（sha256）…',
    /** `已下载 12.3 MB / 80.1 MB`；total 为空时只给已下载量。 */
    downloaded: (received: string, total: string): string => `已下载 ${received}${total !== '' ? ` / ${total}` : ''}`,
    installingRestart: '正在安装并重启',
    preparingInstall: '正在准备安装（挂载安装包、校验签名）…',
    /** Linux / Windows 点「显示安装包」后、等文件管理器打开时。 */
    revealingInstaller: '正在打开安装包所在位置…',
    readyPrefix: '✓ 安装包已下载并校验：',
    installAndRestart: '安装并重启',
    installManually: '改为手动安装（打开安装包）',
    openInstaller: '打开安装包',
    cannotAutoInstall: (reason: string): string => `不能自动安装：${reason}`,
    autoInstallFallback: (reason: string): string => `未能自动安装：${reason}`,
    downloadFailed: '下载失败',
    unknownError: '未知错误',
    redownload: '重新下载',
    download: '下载更新',
    /** `80.1 MB，下载到「下载」文件夹` */
    downloadTo: (size: string): string => `${size}，下载到「下载」文件夹`,
    downloadError: (reason: string): string => `下载失败：${reason}`,
    installError: (reason: string): string => `安装失败：${reason}`,
    /** Linux / Windows：没有自动安装，下载完成后在文件管理器里显示安装包（按系统措辞；macOS 用 openInstaller）。 */
    revealInstaller: {
      mac: '在访达中显示安装包',
      windows: '在资源管理器中显示安装包',
      linux: '打开安装包所在文件夹',
    } satisfies Record<HostOs, string>,
    /** Linux / Windows 的手动安装指引（不能自动安装的原因是「本系统不支持」时，代替原因原文显示）。 */
    manualInstall: {
      windows: '本系统暂不支持自动安装：请先退出 CPM-o Desktop，再运行下载好的安装包完成升级。',
      linux: '本系统暂不支持自动安装：请先退出 CPM-o Desktop，再用下载好的安装包替换旧版本。',
    } satisfies Record<Exclude<HostOs, 'mac'>, string>,
    /** 已在文件管理器里显示安装包。 */
    installerRevealed: '已打开安装包所在位置',
    /** 没能打开所在位置：`没能打开安装包所在位置（<原因>），请手动找到：<路径>`（原因按 desktop.errors 渲染）。 */
    installerRevealFailed: (reason: string, file: string): string => `没能打开安装包所在位置（${reason}），请手动找到：${file}`,
    /** 打开产品首页的下载页（Linux / Windows 手动安装的另一条路）。 */
    openDownloadPage: '打开下载页',
    /** 安装包善后偏好行（仅桌面客户端；提示本身在 shell.installerCleanup）。 */
    cleanup: {
      label: '安装后的安装包',
      ask: '询问',
      delete: '自动删除',
      keep: '保留',
      hint: '安装包下载在「下载」文件夹；新版本首次启动时按此处理：询问=弹一次提示由你决定，自动删除=装成功后直接删，保留=不删也不问。',
      saveFailed: (reason: string): string => `保存失败：${reason}`,
    },
  },
  browser: {
    title: '在浏览器中打开',
    hint: (origin: string): string =>
      `用系统浏览器打开同一个本机服务（${origin}）：屏幕共享（部分系统的桌面窗口不支持）、定位等桌面窗口里用不了的功能在浏览器里可用，数据与设置完全共用。`,
    open: '在浏览器中打开',
    openFailed: (reason: string): string => `打开浏览器失败：${reason}`,
  },
};
