# 桌宠：窗口与会话

桌面壳负责窗口，Web 页面负责交互，本机服务负责会话。以下编号对应源码注释中的契约章节。

## 1. 交互

点击角色可开始对话，通话中可打断语音。拖动角色改变位置。结束对话时可选择是否停止尚未结束的后台任务。

## 2. 配置

[pet 插件](../packages/core/src/plugins/pet/index.ts) 提供[配置字段](config-reference.md#pet)。`enabled` 控制窗口，`pinMode` 控制置顶和隐藏，`role` 留空时使用清单默认角色。窗口大小和界面缩放分别由 `scale`、`uiScale` 控制。

## 3. 启动握手

[本机服务](../packages/admin-server/src/desktop.ts) 在外观行之后、ready 之前输出 `[cpm-harness:pet]` 和单行 JSON，包含 `enabled`、`pinMode`、`startWithMainHidden`、`allWorkspaces`。配置变化时重新发送。

## 4. 原生窗口

[pet.rs](../desktop/src-tauri/src/pet.rs) 负责创建、定位、透明区域穿透与窗口生命周期。前端命令在 [shell.ts](../apps/admin-web/src/pet/shell.ts) 中封装，仅桌宠窗口具有相应权限。

## 5. 菜单

原生菜单负责显示主窗口、导航和退出；会话、静音、角色与大小操作由页面处理。浏览器预览使用页内菜单。

菜单文案跟随界面语言（zh / en，其他语言先回落英文）：页面侧文案在 [messages/&lt;locale&gt;/pet.ts](../apps/admin-web/src/i18n/messages/zh-CN/pet.ts)，原生菜单文案在 [menu_i18n.rs](../desktop/src-tauri/src/menu_i18n.rs)；主窗口页面把界面语言经 `desktop_report_locale` 报给壳（主窗口 `pet` 页面无此权限，由主界面统一上报），桌宠右键菜单与菜单栏读同一语言状态。菜单项 id 不随语言变化。

## 6. 角色包

[内置清单](../apps/admin-web/public/pet/role-packages/index.json) 只包含自研的 **Orb**。Live2D 运行时和角色素材需另行取得并遵守各自许可，见[接入说明](pet-live2d.md)。

## 7. 页面

入口为 [pet.html](../apps/admin-web/pet.html)，本机服务路径为 `/pet`。渲染、手势与状态转换在 [src/pet](../apps/admin-web/src/pet/)。

## 8. 会话归属

主窗口和桌宠只由一个持有者采集和发送音频。其他窗口通过 `GET /api/v1/interaction/live` 和管理 WebSocket 跟随状态，按会话和序号补齐事件。

## 9. 设置

角色列表来自同一份清单。设置页与右键菜单写入同一组配置，配置文件锁定的项不可在界面覆盖。

## 10. 验证

修改跨层字段时同步检查配置、握手及窗口行为，见 [desktop-pet.test.ts](../packages/admin-server/test/desktop-pet.test.ts) 和[桌面壳调试](../desktop/README.md#开发调试)。

## 11. 待机唤醒

`pet.wakeToTalk` 默认关闭。启用后，待机时麦克风保持开启，音频在本机进行唤醒词检测。命中后先释放待机采集，再建立正常语音会话。详见[隐私说明](./user-guide.md)。
