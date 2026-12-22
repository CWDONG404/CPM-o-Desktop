# 浏览器伴读

## 1. 启用

功能默认关闭。在「设置 → 浏览器伴读」中启用并导出扩展，再在 Chromium 浏览器的扩展管理页打开开发者模式，加载已解压的目录。导出的 `config.js` 含本机连接令牌，不要提交或分享。

## 2. 数据流

[扩展](../packages/core/src/plugins/reading-companion/extension/) 读取当前标签页的内容结构，用数字编号标记段落和控件。[本机插件](../packages/core/src/plugins/reading-companion/) 通过带令牌的回环 WebSocket 与扩展通信。总开关关闭时不监听端口。

## 3. 消息

扩展用 `hello` 和 `ping` 建立并维持连接；命令和结果通过 `id` 配对。页面变化与用户点击以事件上报。字段见[共享协议](../packages/protocol/src/reading-companion.ts)。

## 4. 前台工具

`page_read`、`page_highlight` 和 `page_tour` 负责读取、定位和逐步讲解。开关为 `o5-adapter.readingCompanionEnabled`。

## 5. 后台工具

`brain-tools.pageReadEnabled` 控制长文读取和导览准备。翻译与代操作独立启用。翻译会把正文发送给任务模型，点击、填写和标签页操作受工具权限策略约束。

## 6. 配置与诊断

端口或令牌变更后，需要重新导出并重新加载扩展。连接状态见 `GET /api/v1/reading-companion/status`。另见[配置字段](config-reference.md#reading-companion)和[工具指南](./user-guide.md)。
