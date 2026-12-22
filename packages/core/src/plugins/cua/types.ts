/** 原生辅助进程（desktop/cua-helper）返回结构里 cua 插件用到的部分。 */

export interface CuaHelperElement {
  id: string;
  role: string;
  title?: string;
  value?: string;
  frame?: [number, number, number, number];
}

export interface CuaHelperObserveResult {
  app?: { name: string; bundle_id?: string; pid?: number } | null;
  window?: { id: string; title?: string; frame?: [number, number, number, number] } | null;
  focused?: { id: string; role: string; title?: string } | null;
  elements?: CuaHelperElement[];
  truncated?: boolean;
  /** 截图（cua.screenshot 开着且有屏幕录制权限时附上）：模型按图片像素给坐标，执行前换算成全局点坐标。 */
  screenshot?: CuaScreenshot;
}

export interface CuaScreenshot {
  base64: string;
  mime: string;
  width: number;
  height: number;
  /** 显示器点宽 / 图片宽。 */
  scale: number;
  /** 显示器在全局坐标系里的原点（点）。 */
  originX: number;
  originY: number;
  /** 录屏流里的帧序号（单次截图没有）：下次截图拿它问辅助进程「画面变了没」。 */
  seq?: number;
  /** 和 sinceSeq 那一帧比，画面变化的格子比例（0–1；录屏流才有）。 */
  changedFraction?: number;
  sinceSeq?: number;
}

export interface CuaHelperApp {
  name: string;
  bundle_id?: string;
  path?: string;
}

/** 执行动作要用的辅助进程能力（CuaHelperClient 实现；测试注入假实现）。 */
export interface CuaActuator {
  request<T = unknown>(op: string, args?: Record<string, unknown>, opts?: { timeoutMs?: number; dry?: boolean }): Promise<{ result: T; ms: number; rttMs: number }>;
}
