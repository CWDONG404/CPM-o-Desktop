Unicode true
; ============================================================
; CPM-o Desktop Windows 安装器（NSIS 3，makensis 在 Linux / Windows 上都能编）
;
; 用法（Linux 构建镜像 cpmod-desktop-build 里自带 makensis 3.08）：
;
;   LC_ALL=C.UTF-8 makensis -V3 -INPUTCHARSET UTF8 \
;     -DSRC_DIR=/path/to/assembled \
;     -DVERSION=0.2.55 \
;     -DOUTFILE=/path/to/out/cpm-o-desktop-0.2.60-windows-amd64-setup.exe \
;     desktop/ci/windows/installer.nsi
;
;   （Windows 上把 -D 写成 /D 即可。）
;   SRC_DIR / OUTFILE / ICON 请给绝对路径：makensis 编译时先切到本文件所在目录，相对路径会从那里算。
;   本文件带 UTF-8 BOM，不加 -INPUTCHARSET 也能正确读中文。Linux 上必须在 UTF-8 locale 下跑
;   （LC_ALL=C.UTF-8）：payload 里有非 ASCII 文件名（如唤醒词模型目录）时，POSIX locale 下的
;   makensis 3.08 会直接段错误（实测 rc=139）。
;
; 参数：
;   SRC_DIR   必填。已组装好的安装目录（就是装好后 $INSTDIR 的样子）：
;               <根>\cpm-harness.exe      Tauri 壳
;               <根>\cpm-node.exe         内置 Node 22
;               <根>\resources\app\       payload（约 3–5 万个文件）
;             只打包这三样；<根> 下别的东西一律不进安装包（卸载器只认这三样，打进去就删不干净）。
;             软链接会被 makensis 解引用成实体文件——Windows 的 payload 不要依赖软链。
;   VERSION   必填。裸 semver（0.2.55 / 0.3.0-beta.1 / 0.3.0+build.7），与 app-version.json、depot 一致。
;             文件版本资源（VIProductVersion）只认 X.X.X.X：取 主.次.修订.0，预发布 / 构建元数据丢掉。
;   OUTFILE   必填。输出的安装器 exe 路径。
;   ICON      可选。安装器 / 卸载器图标，缺省 desktop/src-tauri/icons/icon.ico（按本文件位置找）。
;   VI_VERSION 可选。直接指定 X.X.X.X 格式的文件版本，跳过从 VERSION 推导。
;   HOMEPAGE  可选。产品首页，写进卸载项的 URLInfoAbout（「关于」里那条链接）。**脚本不内置地址**：
;             不给就不写这条注册表值。build.sh 从 CPM_HOMEPAGE_URL 传进来。
;   PUBLISHER 可选。发行方署名，写进卸载项的 Publisher 与版本资源的 CompanyName；不给就两条都不写。
;             build.sh 从 CPM_PUBLISHER 传进来。
;   COPYRIGHT 可选。版本资源的 LegalCopyright；不给就不写。build.sh 从 CPM_COPYRIGHT 传进来。
;   ESTIMATED_SIZE_KB 可选。卸载项 EstimatedSize（单位 KB）：build.sh 构建期从组装目录 du -sk 算好传进来。
;             安装器装完后 ${GetSize} 扫 $INSTDIR（约 3 万个文件）会让交互安装的 UI 冻结十几分钟（issue #10），
;             所以走这条编译期常量；手工 makensis 没给时才退回装完实测（旧行为）。
;
; 装到哪里 / 行为：
;   - 每用户安装，不要管理员：$LOCALAPPDATA\Programs\CPM-o Desktop（安装页可改；再次安装默认沿用上次的位置）
;   - 开始菜单「CPM-o Desktop」快捷方式；桌面快捷方式首次安装时创建，升级时只在它还在时刷新（用户删了就不再加回来）
;   - 「设置 › 应用 › 已安装的应用」卸载项：HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\cn.modelbest.cpm-harness
;   - 覆盖安装（含应用内更新的静默安装 /S）：先结束本安装目录里跑着的进程（壳 + sidecar + 随包 Node / Python），
;     再删掉旧的 cpm-harness.exe、cpm-node.exe、resources\（payload 每版文件集合不同，残留旧文件会出问题），
;     不整个删 $INSTDIR（用户可能把它改成了放着别的东西的目录）
;   - 静默安装（/S）装完不自动启动，是否重启由调用方（应用内更新）决定；交互安装完成页可勾「运行 CPM-o Desktop」
;   - WebView2 运行时：没装时交互模式提示并可打开微软下载页（不内置引导程序）；静默模式只记日志
;   - 卸载不删数据目录 ${CPMO_HOME:-${CPM_HARNESS_HOME:-%USERPROFILE%\.cpm-harness}}，卸载页上写明它在哪
;   - 安装 / 卸载的关键步骤追加到 <数据目录>\logs\update.log（与换包脚本同一份日志；只写 ASCII，免得编码问题）
;
; 退出码：0 成功；1 用户取消；2 失败（静默模式下结束不了占用文件的进程 / 删不掉旧文件 / 系统不支持）。
; ============================================================

; ─── 参数检查 ────────────────────────────────────────────────────────

!ifndef SRC_DIR
  !error "缺少 /DSRC_DIR=<已组装的安装目录>（里面要有 cpm-harness.exe、cpm-node.exe、resources\app\）"
!endif
!ifndef VERSION
  !error "缺少 /DVERSION=<semver>，例如 /DVERSION=0.2.55"
!endif
!ifndef OUTFILE
  !error "缺少 /DOUTFILE=<输出的安装器 exe 路径>"
!endif
!ifndef ICON
  ; makensis 编译时会先切到本 .nsi 所在目录（不要加 /NOCD），所以相对路径从这里算；
  ; ${__FILEDIR__} 在用相对路径调用 makensis 时也是相对的、切目录后就错了，不能用它。
  ; Linux 上的 makensis 读图标时不把反斜杠换成 /，按宿主系统选分隔符。
  !ifdef NSIS_WIN32_MAKENSIS
    !define ICON "..\..\src-tauri\icons\icon.ico"
  !else
    !define ICON "../../src-tauri/icons/icon.ico"
  !endif
!endif

; semver → X.X.X.X：先去掉 +构建元数据、再去掉 -预发布，剩下的 主.次.修订 补一个 .0
!ifndef VI_VERSION
  !searchparse /noerrors "${VERSION}+" "" _VER_NOBUILD "+"
  !searchparse /noerrors "${_VER_NOBUILD}-" "" _VER_CORE "-"
  !searchparse /noerrors "${_VER_CORE}..." "" _VER_MAJ "." _VER_MIN "." _VER_PAT "."
  !if "${_VER_MAJ}" == ""
    !error "VERSION=${VERSION} 不是 X.Y.Z[-预发布][+构建] 格式（或用 /DVI_VERSION=X.X.X.X 直接指定文件版本）"
  !endif
  !if "${_VER_MIN}" == ""
    !error "VERSION=${VERSION} 不是 X.Y.Z[-预发布][+构建] 格式（或用 /DVI_VERSION=X.X.X.X 直接指定文件版本）"
  !endif
  !if "${_VER_PAT}" == ""
    !error "VERSION=${VERSION} 不是 X.Y.Z[-预发布][+构建] 格式（或用 /DVI_VERSION=X.X.X.X 直接指定文件版本）"
  !endif
  !define VI_VERSION "${_VER_MAJ}.${_VER_MIN}.${_VER_PAT}.0"
!endif

; ─── 常量 ────────────────────────────────────────────────────────────

!define PRODUCT_NAME "CPM-o Desktop"
!define MAIN_EXE "cpm-harness.exe"
!define NODE_EXE "cpm-node.exe"
!define UNINSTALLER "uninstall.exe"
; 与 tauri.conf.json 的 identifier 相同，作为「已安装的应用」卸载项的固定键（换版本不变）
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\cn.modelbest.cpm-harness"
; 发行方署名与产品首页：**脚本里不内置**，由构建方用 /DPUBLISHER= /DHOMEPAGE= 注入
; （build.sh 从环境变量 CPM_PUBLISHER / CPM_HOMEPAGE_URL 传进来，与 .deb 的 Maintainer / Homepage
;  和关于页的产品首页是同一组值）。没注入 = 空 = 没有这项：卸载项里那条注册表值干脆不写，
; 而不是写一个空串或一个打不开的地址进每个用户的注册表。
!ifndef PUBLISHER
  !define PUBLISHER ""
!endif
!ifndef HOMEPAGE
  !define HOMEPAGE ""
!endif
; 版本资源里的版权行同理（留空则不写这条资源键）
!ifndef COPYRIGHT
  !define COPYRIGHT ""
!endif
; Microsoft Edge WebView2 运行时：Clients 键下 pv 非空且不是 0.0.0.0 = 已安装（微软文档的判定方法）
!define WEBVIEW2_GUID "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
!define WEBVIEW2_URL "https://go.microsoft.com/fwlink/p/?LinkId=2124703"

; ─── 安装器基本属性 ──────────────────────────────────────────────────

Name "${PRODUCT_NAME} ${VERSION}"
OutFile "${OUTFILE}"
SetCompressor /SOLID lzma
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\Programs\${PRODUCT_NAME}"
InstallDirRegKey HKCU "${UNINST_KEY}" "InstallLocation"
ShowInstDetails show
ShowUninstDetails show
ManifestDPIAware true
BrandingText "${PRODUCT_NAME} ${VERSION}"

VIProductVersion "${VI_VERSION}"
VIFileVersion "${VI_VERSION}"

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "WordFunc.nsh"
!include "x64.nsh"
!include "WinVer.nsh"

Var DataDir      ; 数据目录（卸载页提示 + update.log）
Var PrevVersion  ; 上次安装的版本（空 = 首次安装）

; ─── 界面（MUI2，英文 + 简体中文）──────────────────────────────────

!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!define MUI_ABORTWARNING
!define MUI_UNABORTWARNING

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
; 完成页可选「运行」；静默安装没有完成页，所以不会自动启动
!define MUI_FINISHPAGE_RUN "$INSTDIR\${MAIN_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "$(TextRunApp)"
!insertmacro MUI_PAGE_FINISH

!define MUI_UNCONFIRMPAGE_TEXT_TOP "$(TextDataKept)"
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!define MUI_FINISHPAGE_TEXT "$(TextUnFinished)"
!insertmacro MUI_UNPAGE_FINISH

; 语言：English 放在前面做缺省兜底——用户系统语言不在已声明列表里时 NSIS 用第一个声明的语言；
; 中文 Windows 匹配到 SimpChinese，其它语言（含英文）落回 English。
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"

; 版本信息资源（资源管理器「属性 › 详细信息」）：两套语言块都写，资源管理器按自己的界面语言挑
VIAddVersionKey /LANG=${LANG_ENGLISH} "ProductName" "${PRODUCT_NAME}"
VIAddVersionKey /LANG=${LANG_ENGLISH} "ProductVersion" "${VERSION}"
VIAddVersionKey /LANG=${LANG_ENGLISH} "FileVersion" "${VERSION}"
VIAddVersionKey /LANG=${LANG_ENGLISH} "FileDescription" "${PRODUCT_NAME} Setup"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "ProductName" "${PRODUCT_NAME}"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "ProductVersion" "${VERSION}"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "FileVersion" "${VERSION}"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "FileDescription" "${PRODUCT_NAME} 安装程序"
!if "${PUBLISHER}" != ""
  VIAddVersionKey /LANG=${LANG_ENGLISH} "CompanyName" "${PUBLISHER}"
  VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "CompanyName" "${PUBLISHER}"
!endif
!if "${COPYRIGHT}" != ""
  VIAddVersionKey /LANG=${LANG_ENGLISH} "LegalCopyright" "${COPYRIGHT}"
  VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "LegalCopyright" "${COPYRIGHT}"
!endif

; ─── 界面文字（集中在这里，逻辑里只引用键；两种语言各一份，键与中文一一对应）──

LangString TextRunApp ${LANG_ENGLISH} "Run ${PRODUCT_NAME}"
LangString TextRunApp ${LANG_SIMPCHINESE} "运行 ${PRODUCT_NAME}"
LangString TextDataKept ${LANG_ENGLISH} "${PRODUCT_NAME} will be removed from your computer. Your data (settings, conversations, logs) is kept in $DataDir and will not be deleted."
LangString TextDataKept ${LANG_SIMPCHINESE} "将从你的电脑上卸载 ${PRODUCT_NAME}。你的数据（配置、对话、日志）保存在 $DataDir，卸载不会删除它。"
LangString TextUnFinished ${LANG_ENGLISH} "${PRODUCT_NAME} has been uninstalled.$\r$\n$\r$\nYour data is still kept in:$\r$\n$DataDir$\r$\n$\r$\nReinstalling later will pick up right where you left off; once you are sure you no longer need it, you can delete that folder yourself."
LangString TextUnFinished ${LANG_SIMPCHINESE} "${PRODUCT_NAME} 已卸载。$\r$\n$\r$\n你的数据仍保存在：$\r$\n$DataDir$\r$\n$\r$\n以后重新安装会接着用这些数据；确定不再需要时可以手动删除这个文件夹。"
LangString MsgUnsupported ${LANG_ENGLISH} "${PRODUCT_NAME} supports 64-bit Windows 10 and later only."
LangString MsgUnsupported ${LANG_SIMPCHINESE} "${PRODUCT_NAME} 只支持 64 位 Windows 10 及以上版本。"
LangString MsgAppRunning ${LANG_ENGLISH} "${PRODUCT_NAME} is running (in $INSTDIR).$\r$\n$\r$\nYes: close it for me (ongoing conversations will be interrupted)$\r$\nNo: I will quit it myself, then continue$\r$\nCancel: abort this operation"
LangString MsgAppRunning ${LANG_SIMPCHINESE} "${PRODUCT_NAME} 正在运行（$INSTDIR）。$\r$\n$\r$\n是：替我关闭它（正在进行的对话会中断）$\r$\n否：我自己退出后再继续$\r$\n取消：放弃这次操作"
LangString MsgAppStillRunning ${LANG_ENGLISH} "Could not close the running ${PRODUCT_NAME}.$\r$\n$\r$\nPlease end cpm-harness.exe and cpm-node.exe (in $INSTDIR) in Task Manager, then click $\"Retry$\"."
LangString MsgAppStillRunning ${LANG_SIMPCHINESE} "没能关闭正在运行的 ${PRODUCT_NAME}。$\r$\n$\r$\n请在任务管理器里结束 cpm-harness.exe 与 cpm-node.exe（位于 $INSTDIR）后点「重试」。"
LangString MsgRemoveOldFailed ${LANG_ENGLISH} "Could not delete the old version's files ($INSTDIR\resources); a program may still be using them.$\r$\n$\r$\nPlease close ${PRODUCT_NAME} and the windows it opened, then click $\"Retry$\"."
LangString MsgRemoveOldFailed ${LANG_SIMPCHINESE} "删不掉旧版本的文件（$INSTDIR\resources），可能仍有程序在占用它。$\r$\n$\r$\n请关闭 ${PRODUCT_NAME} 及其打开的窗口后点「重试」。"
LangString MsgForeignResources ${LANG_ENGLISH} "The selected folder $INSTDIR already contains a resources folder, but ${PRODUCT_NAME} is not installed there.$\r$\n$\r$\nTo avoid overwriting another program's files, please choose a different, empty folder (default: $LOCALAPPDATA\Programs\${PRODUCT_NAME})."
LangString MsgForeignResources ${LANG_SIMPCHINESE} "所选目录 $INSTDIR 里已经有一个 resources 文件夹，但这里并没有安装 ${PRODUCT_NAME}。$\r$\n$\r$\n为免覆盖别的程序的文件，请换一个空目录（缺省：$LOCALAPPDATA\Programs\${PRODUCT_NAME}）。"
LangString MsgNeedWebView2 ${LANG_ENGLISH} "The Microsoft Edge WebView2 Runtime was not detected. ${PRODUCT_NAME} needs it to display its interface (it comes with Windows 11, but is missing on some Windows 10 systems).$\r$\n$\r$\nInstallation will continue. Open the Microsoft download page now? Once WebView2 is installed, simply start ${PRODUCT_NAME} again."
LangString MsgNeedWebView2 ${LANG_SIMPCHINESE} "没有检测到 Microsoft Edge WebView2 运行时，${PRODUCT_NAME} 的界面要靠它显示（Windows 11 自带，部分 Windows 10 没有）。$\r$\n$\r$\n安装会继续。是否现在打开微软的下载页？装好 WebView2 后再启动 ${PRODUCT_NAME} 即可。"

; ─── 安装 / 卸载共用的函数（un. 前缀各定义一份）─────────────────────

!macro COMMON_FUNCTIONS UN

; 数据目录：${CPMO_HOME:-${CPM_HARNESS_HOME:-%USERPROFILE%\.cpm-harness}}（与壳、sidecar 同一规则）
Function ${UN}ResolveDataDir
  ReadEnvStr $DataDir CPMO_HOME
  ${If} $DataDir == ""
    ReadEnvStr $DataDir CPM_HARNESS_HOME
  ${EndIf}
  ${If} $DataDir == ""
    StrCpy $DataDir "$PROFILE\.cpm-harness"
  ${EndIf}
FunctionEnd

; 追加一行到 <数据目录>\logs\update.log 并 DetailPrint。入参：栈顶 = 一行 ASCII 文本。
; FileWrite 在 Unicode 安装器里按系统 ANSI 代码页写，日志行只写 ASCII 才不会和 sidecar 写的 UTF-8 混出乱码。
Function ${UN}WriteLog
  Exch $R9
  Push $R8
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  DetailPrint "$R9"
  CreateDirectory "$DataDir\logs"
  ClearErrors
  FileOpen $R8 "$DataDir\logs\update.log" a
  ${IfNot} ${Errors}
    FileSeek $R8 0 END
    ${${UN}GetTime} "" "L" $0 $1 $2 $3 $4 $5 $6
    FileWrite $R8 "$2-$1-$0T$4:$5:$6 [installer] $R9$\n"
    FileClose $R8
  ${EndIf}
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
  Pop $R8
  Pop $R9
FunctionEnd

; 本安装目录里的程序还在跑吗？出参 $R0 = 1 / 0。
; 判定：运行中的 exe 不能被以写方式打开（共享冲突）——按路径判断，不会误认别处的同名程序。
; 孤儿 sidecar（壳已退、cpm-node 还在）也会锁住 cpm-node.exe，一并算「在跑」。
Function ${UN}IsAppRunning
  StrCpy $R0 0
  ${If} ${FileExists} "$INSTDIR\${MAIN_EXE}"
    ClearErrors
    FileOpen $R1 "$INSTDIR\${MAIN_EXE}" a
    ${If} ${Errors}
      StrCpy $R0 1
    ${Else}
      FileClose $R1
    ${EndIf}
  ${EndIf}
  ${If} $R0 == 0
  ${AndIf} ${FileExists} "$INSTDIR\${NODE_EXE}"
    ClearErrors
    FileOpen $R1 "$INSTDIR\${NODE_EXE}" a
    ${If} ${Errors}
      StrCpy $R0 1
    ${Else}
      FileClose $R1
    ${EndIf}
  ${EndIf}
FunctionEnd

; 结束可执行文件在 $INSTDIR 下的所有进程（壳 cpm-harness 排最前、连进程树一起：taskkill /T /F；
; 再扫一遍剩下的 cpm-node / 随包 Python 等孤儿）。按路径过滤，不碰别处装的同名程序。
; PowerShell 不可用时退回 `taskkill /T /F /IM cpm-harness.exe`：这时按名字杀，会连别处的 cpm-harness 一起结束
;（壳一死，sidecar 读到 stdin EOF 自行退出；壳的 Job Object 也会带走它的子进程）。
Function ${UN}KillAppProcesses
  Push $R2
  Push $R3
  ; PowerShell 单引号字符串里的 ' 要写成 ''
  ${${UN}WordReplace} "$INSTDIR\" "'" "''" "+" $R2
  nsExec::ExecToLog `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$d='$R2'; $$p=@(Get-CimInstance Win32_Process | Where-Object { $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$d, [StringComparison]::OrdinalIgnoreCase) } | Sort-Object { $$_.Name -ne 'cpm-harness.exe' }); foreach ($$x in $$p) { Write-Output ('kill pid ' + $$x.ProcessId + ' ' + $$x.Name); taskkill.exe /T /F /PID $$x.ProcessId 2>&1 | Out-Null }; exit 0"`
  Pop $R3
  ${If} $R3 != 0
    Push "powershell unavailable (rc=$R3), falling back to taskkill /T /F /IM ${MAIN_EXE}"
    Call ${UN}WriteLog
    nsExec::ExecToLog `"$SYSDIR\taskkill.exe" /T /F /IM ${MAIN_EXE}`
    Pop $R3
  ${EndIf}
  Pop $R3
  Pop $R2
FunctionEnd

; 确保本安装目录里的程序都退出了：交互模式先问（是 = 替我关闭 / 否 = 我自己关后再查 / 取消 = 放弃），
; 静默模式直接结束；结束后最多等 10 秒。关不掉：交互模式可重试，静默模式退出码 2。
Function ${UN}EnsureAppClosed
  Push $R0
  Push $R1
  Push $R4
  ${Do}
    Call ${UN}IsAppRunning
    ${If} $R0 == 0
      ${Break}
    ${EndIf}
    MessageBox MB_YESNOCANCEL|MB_ICONEXCLAMATION "$(MsgAppRunning)" /SD IDYES IDYES kill IDNO again
    Push "cancelled: app still running in $INSTDIR"
    Call ${UN}WriteLog
    SetErrorLevel 1
    Quit
    kill:
      Push "app is running in $INSTDIR, closing it"
      Call ${UN}WriteLog
      Call ${UN}KillAppProcesses
      StrCpy $R4 0
      ${Do}
        Sleep 500
        IntOp $R4 $R4 + 1
        Call ${UN}IsAppRunning
        ${If} $R0 == 0
        ${OrIf} $R4 >= 20
          ${Break}
        ${EndIf}
      ${Loop}
      ${If} $R0 == 1
        Push "failed to close the running app in $INSTDIR"
        Call ${UN}WriteLog
        MessageBox MB_RETRYCANCEL|MB_ICONSTOP "$(MsgAppStillRunning)" /SD IDCANCEL IDRETRY again
        SetErrorLevel 2
        Quit
      ${EndIf}
    again:
  ${Loop}
  Pop $R4
  Pop $R1
  Pop $R0
FunctionEnd

; 删掉本安装器装过的东西（不碰 $INSTDIR 里的其它文件）：两个 exe、resources\、卸载器。
; resources\ 只在这里确实装着 CPM-o Desktop（有 cpm-harness.exe 或卸载器）时才删，免得用户选了别的目录时误删同名文件夹。
; 出参 $R0 = 1 成功 / 0 删不干净（有文件被占用）。
Function ${UN}RemoveOwnedFiles
  StrCpy $R0 1
  ${If} ${FileExists} "$INSTDIR\${MAIN_EXE}"
  ${OrIf} ${FileExists} "$INSTDIR\${UNINSTALLER}"
    ClearErrors
    RMDir /r "$INSTDIR\resources"
    ${If} ${FileExists} "$INSTDIR\resources\*.*"
      StrCpy $R0 0
    ${EndIf}
  ${EndIf}
  ClearErrors
  Delete "$INSTDIR\${MAIN_EXE}"
  Delete "$INSTDIR\${NODE_EXE}"
  ${If} ${FileExists} "$INSTDIR\${MAIN_EXE}"
  ${OrIf} ${FileExists} "$INSTDIR\${NODE_EXE}"
    StrCpy $R0 0
  ${EndIf}
FunctionEnd

!macroend

!insertmacro COMMON_FUNCTIONS ""
!insertmacro COMMON_FUNCTIONS "un."

; WebView2 运行时装了没有：出参 $R0 = 1 / 0。
; 微软文档：HKLM\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{GUID}（机器级）或
; HKCU\Software\Microsoft\EdgeUpdate\Clients\{GUID}（用户级）的 pv 非空且不是 0.0.0.0。
Function HasWebView2
  StrCpy $R0 0
  ReadRegStr $R1 HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\${WEBVIEW2_GUID}" "pv"
  ${If} $R1 == ""
  ${OrIf} $R1 == "0.0.0.0"
    ReadRegStr $R1 HKCU "Software\Microsoft\EdgeUpdate\Clients\${WEBVIEW2_GUID}" "pv"
  ${EndIf}
  ${If} $R1 == ""
  ${OrIf} $R1 == "0.0.0.0"
    ; 兜底：64 位视图（个别环境键只在这里）
    SetRegView 64
    ReadRegStr $R1 HKLM "SOFTWARE\Microsoft\EdgeUpdate\Clients\${WEBVIEW2_GUID}" "pv"
    SetRegView default
  ${EndIf}
  ${If} $R1 != ""
  ${AndIf} $R1 != "0.0.0.0"
    StrCpy $R0 1
  ${EndIf}
FunctionEnd

; ─── 安装 ────────────────────────────────────────────────────────────

Function .onInit
  SetShellVarContext current
  ${IfNot} ${RunningX64}
  ${OrIfNot} ${AtLeastWin10}
    MessageBox MB_OK|MB_ICONSTOP "$(MsgUnsupported)" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
  Call ResolveDataDir
  ReadRegStr $PrevVersion HKCU "${UNINST_KEY}" "DisplayVersion"
FunctionEnd

Section "${PRODUCT_NAME}" SecMain
  SectionIn RO
  ${If} $PrevVersion != ""
  ${AndIf} ${FileExists} "$INSTDIR\${MAIN_EXE}"
    Push "install ${VERSION} over $PrevVersion"
  ${Else}
    StrCpy $PrevVersion ""
    Push "install ${VERSION} (fresh)"
  ${EndIf}
  Call WriteLog

  ; 目标目录里有 resources\ 却不是我们的安装：拒绝（不往别人的文件夹里混文件，也不删它）
  ${If} ${FileExists} "$INSTDIR\resources\*.*"
  ${AndIfNot} ${FileExists} "$INSTDIR\${MAIN_EXE}"
  ${AndIfNot} ${FileExists} "$INSTDIR\${UNINSTALLER}"
    Push "refused: $INSTDIR\resources exists but is not a CPM-o Desktop install"
    Call WriteLog
    MessageBox MB_OK|MB_ICONSTOP "$(MsgForeignResources)" /SD IDOK
    SetErrorLevel 2
    Abort
  ${EndIf}

  ; 覆盖安装：先让旧版本退出，再删旧文件（payload 每版文件集合不同）
  Call EnsureAppClosed
  ${Do}
    Call RemoveOwnedFiles
    ${If} $R0 == 1
      ${Break}
    ${EndIf}
    Push "failed to remove old files in $INSTDIR"
    Call WriteLog
    MessageBox MB_RETRYCANCEL|MB_ICONSTOP "$(MsgRemoveOldFailed)" /SD IDCANCEL IDRETRY retry_remove
    SetErrorLevel 2
    Abort
    retry_remove:
    Call EnsureAppClosed
  ${Loop}

  SetOutPath "$INSTDIR"
  File "${SRC_DIR}\${MAIN_EXE}"
  File "${SRC_DIR}\${NODE_EXE}"
  SetOutPath "$INSTDIR\resources"
  File /r "${SRC_DIR}\resources\*"
  SetOutPath "$INSTDIR"

  WriteUninstaller "$INSTDIR\${UNINSTALLER}"

  ; 快捷方式：开始菜单每次都写；桌面首次安装时建，升级时只在它还在时刷新
  CreateShortCut "$SMPROGRAMS\${PRODUCT_NAME}.lnk" "$INSTDIR\${MAIN_EXE}" "" "$INSTDIR\${MAIN_EXE}" 0
  ${If} $PrevVersion == ""
  ${OrIf} ${FileExists} "$DESKTOP\${PRODUCT_NAME}.lnk"
    CreateShortCut "$DESKTOP\${PRODUCT_NAME}.lnk" "$INSTDIR\${MAIN_EXE}" "" "$INSTDIR\${MAIN_EXE}" 0
  ${EndIf}

  ; 「已安装的应用」卸载项（每用户：HKCU）
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "${PRODUCT_NAME}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${VERSION}"
!if "${PUBLISHER}" != ""
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "${PUBLISHER}"
!endif
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\${MAIN_EXE},0"
  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\${UNINSTALLER}"'
  WriteRegStr HKCU "${UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\${UNINSTALLER}" /S'
!if "${HOMEPAGE}" != ""
  ; 没有首页就不写这条：宁可「关于」里少一行，也不往每个用户的注册表里写个打不开的地址
  WriteRegStr HKCU "${UNINST_KEY}" "URLInfoAbout" "${HOMEPAGE}"
!endif
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1
  ; EstimatedSize 单位 KB。build.sh 构建期用 du -sk 从组装目录算好传进来（-DESTIMATED_SIZE_KB）：
  ; 装完后 ${GetSize} 扫 $INSTDIR 要遍历约 3 万个文件，交互安装的 UI 会冻结十几分钟（issue #10）。
  !ifdef ESTIMATED_SIZE_KB
    WriteRegDWORD HKCU "${UNINST_KEY}" "EstimatedSize" ${ESTIMATED_SIZE_KB}
  !else
    ; 手工 makensis 没传就退回装完实测（仅缺省安装路径的口径略有出入，可接受）
    ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
    WriteRegDWORD HKCU "${UNINST_KEY}" "EstimatedSize" "$0"
  !endif

  ; WebView2：没装不拦安装（用户可以之后再装），交互模式给下载页
  Call HasWebView2
  ${If} $R0 == 0
    Push "WebView2 runtime not found; the UI needs it (${WEBVIEW2_URL})"
    Call WriteLog
    MessageBox MB_YESNO|MB_ICONEXCLAMATION "$(MsgNeedWebView2)" /SD IDNO IDNO webview2_done
    ExecShell "open" "${WEBVIEW2_URL}"
    webview2_done:
  ${EndIf}

  Push "install ${VERSION} done: $INSTDIR"
  Call WriteLog
SectionEnd

; ─── 卸载 ────────────────────────────────────────────────────────────

Function un.onInit
  SetShellVarContext current
  Call un.ResolveDataDir
FunctionEnd

Section "Uninstall"
  Push "uninstall from $INSTDIR"
  Call un.WriteLog
  Call un.EnsureAppClosed
  Call un.RemoveOwnedFiles
  ${If} $R0 == 0
    Push "uninstall: some files in $INSTDIR could not be removed (in use)"
    Call un.WriteLog
  ${EndIf}
  Delete "$SMPROGRAMS\${PRODUCT_NAME}.lnk"
  Delete "$DESKTOP\${PRODUCT_NAME}.lnk"
  DeleteRegKey HKCU "${UNINST_KEY}"
  Delete "$INSTDIR\${UNINSTALLER}"
  ; 只删空目录：用户放进安装目录的别的文件不动
  RMDir "$INSTDIR"
  Push "uninstall done; data kept in $DataDir"
  Call un.WriteLog
SectionEnd
