# 外观与配色

管理界面和 Coding 前台都支持标准主题和玻璃主题。修改外观时要同时检查浏览器和桌面壳，尤其是首屏及切换配色后的明暗状态。

- **配色**：[管理界面](../apps/admin-web/src/theme/palettes.ts) 和 [Coding 前台](../apps/coding-web/src/theme/palettes.ts) 分别维护调色板。组件优先使用主题变量。
- **主题作用域**：玻璃主题的样式限定在 `html[data-cpm-theme='glass']` 下。平台未提供原生材质时使用 CSS 回退。
- **窗口**：[原生层](../desktop/src-tauri/src/appearance.rs) 根据 [sidecar 握手](../desktop/README.md) 切换材质、透明度和标题栏。通过特性检测使用可选能力，支持系统的减少透明度设置。
- **验证**：检查浅色和深色、切回标准主题、窗口缩放及首次加载。macOS 可运行 `bash desktop/dev/test-shell.sh`，会启动真实窗口。

[配置字段](config-reference.md#appearance) · [平台差异](multiplatform.md)
