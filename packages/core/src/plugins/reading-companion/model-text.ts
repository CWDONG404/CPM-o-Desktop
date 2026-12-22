/**
 * 浏览器伴读：给模型看的话（工具结果里的失败说明 / 指路）——集中在这里，业务逻辑只抛机器码（ReadingCompanionError.code）。
 * 前台（interaction-bridge 的 page_* 工具）与后台（brain 的 page_* 工具）共用；用户界面文案不在这里（admin-web messages）。
 */
import type { ReadingCompanionErrorCode } from '@cpmo/protocol';

const ERROR_TEXT: Readonly<Record<ReadingCompanionErrorCode, string>> = {
  disabled: '浏览器伴读没有启用（「设置 › 浏览器伴读」里的「启用浏览器伴读」开关）。如实告诉用户，不要假装看到了网页。',
  not_connected:
    '浏览器里的伴读扩展没有连上。请用户到「设置 › 浏览器伴读」启用浏览器伴读、点「导出扩展」，再到 chrome://extensions 加载它；不要假装看到了网页。',
  reconnecting: '伴读扩展暂时断线（浏览器可能在后台休眠，正在自动重连）。请用户切到浏览器窗口点一下页面，稍后再试。',
  timeout: '浏览器没有及时回应（操作可能已经生效）。可以请用户看一眼页面，需要时再试一次。',
  disconnected: '伴读扩展连接中途断了。请用户切到浏览器窗口点一下页面，稍后再试。',
  send_failed: '没能把指令发给浏览器扩展，稍后再试。',
  no_active_tab: '浏览器里没有正在看的标签页。请用户先打开要讲的网页。',
  restricted_page: '当前标签页是浏览器内部页面或扩展商店，扩展不能操作。请用户切到普通网页。',
  block_not_found: '页面上找不到这个编号的位置（页面可能刷新或换了）。先重新读一次页面（page_read），用新的编号，不要重试旧编号。',
  no_tour: '现在没有进行中的导览（可能已被用户关掉或页面刷新）。要继续讲就重新 page_tour start。',
  bad_args: '参数不对：编号是页面读取结果里的整数。',
  unknown_action: '扩展版本太旧，不认识这个操作。请用户到「设置 › 浏览器伴读」重新导出扩展，并在 chrome://extensions 点「重新加载」。',
  script_error: '浏览器里执行出错了，可以换个位置或稍后再试。',
};

/** 失败说明（机器码 → 给模型的一句话）。 */
export function readingCompanionErrorText(code: ReadingCompanionErrorCode): string {
  return ERROR_TEXT[code];
}

/** 这些失败说明「扩展没连上」类——工具层据此记下「告诉过模型没连上」，扩展重连后补一句纠正。 */
export function isDisconnectedCode(code: ReadingCompanionErrorCode): boolean {
  return code === 'not_connected' || code === 'reconnecting' || code === 'disconnected';
}
