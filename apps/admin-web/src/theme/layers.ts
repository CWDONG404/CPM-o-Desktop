/**
 * 层级阶梯（z-index 一处登记）：页面内的浮层按这张表取值，不在组件里散落魔数。
 *
 * 三段式，从下往上：
 * 1. 页内浮层（1–999）——跟着页面走、不接管整屏：边界把手 / 视频小窗 / 观测抽屉 / 放大演示；
 * 2. 弹窗段（1000+）——antd Modal / Drawer 缺省 1000（会话舱 1009 / 1010 贴着它上面，
 *    二级「高级设置」1100、三级 JSON 编辑 1200 在 settings/compact/compactModel.ts），
 *    必须可交互的确认框一律压在第 1 段之上；
 * 3. 壳与全局（2000+）——overlay 标题栏拖动条 2000（theme/glass.css）、全局提示 / 通知 2010 / 2050。
 *
 * 放大演示落在第 1 段的顶端：压住同段所有浮层（小窗 / 抽屉 / 把手），但低于任何弹窗——
 * 演示期间弹出的确认框、设置弹窗仍要能看见能点。
 */

/** 可拖边界把手（layout/ResizeHandle）。 */
export const Z_RESIZE_HANDLE = 5;
/** 视频小窗（components/chat/VideoWindow，可拖浮窗）。 */
export const Z_VIDEO_WINDOW = 40;
/** 观测指标抽屉（components/workspace/MetricsDrawer，贴边浮层）。 */
export const Z_METRICS_DRAWER = 100;
/** 放大演示层（components/chat/VideoPresentOverlay）：页内浮层的最上层。 */
export const Z_VIDEO_PRESENT = 900;
/** antd Modal / Drawer 缺省层：这里只登记，不去改 antd 的值——用来钉住"演示层必须更低"。 */
export const Z_MODAL_BASE = 1000;

/**
 * 拍照快门覆盖层（components/photos/PhotoShutterOverlay：倒计时数字 + 快门闪光）：第 3 段的最上层。
 * 纯视觉、pointer-events:none，从不挡操作——所以可以压住弹窗与全局提示：拍照那一下不管开着什么都要看得见。
 */
export const Z_PHOTO_SHUTTER = 2100;
