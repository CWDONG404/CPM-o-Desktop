 * - 开始前 GET /api/v1/cua/status（cuaStartBlocker）：插件没开 / 指令模式模型没配 / asr 路线本机语音模型没就绪 /
 *   - o5（MiniCPM-o 5.5 控制 / Freefall）：普通交互会话（session.start.surface='cua'、不带口播、带视频，让 MiniCPM-o 5.5 实时听 + 看屏幕，
 *     直接调 act / find / check / say / draw 工具由 core 本地执行）；cua.event 随 /ws/interaction 下发
import { apiGet, apiPost } from '../api/http';
import { useLocaleStore } from '../i18n/locale';
/** 连 /ws/cua 时带上的界面语言查询参数名（服务端据此选用中文还是英文的指令模型提示词）。 */
export const CUA_LOCALE_QUERY = 'locale';
/** 指令操作所需的系统权限状态（null = 未知 / 还没探测到）。 */
export interface CuaPermissions {
  accessibility: boolean | null;
  screen_recording: boolean | null;
  post_events: boolean | null;
  input_monitoring: boolean | null;
  microphone?: boolean | null;
}

  permissions?: CuaPermissions;
}

function parsePermission(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
  const permsRaw = typeof value.permissions === 'object' && value.permissions !== null ? (value.permissions as Record<string, unknown>) : undefined;
  const accessibility = parsePermission(value.accessibility);
  const permissions: CuaPermissions | undefined =
    permsRaw !== undefined
      ? {
          accessibility: parsePermission(permsRaw.accessibility) ?? accessibility,
          screen_recording: parsePermission(permsRaw.screen_recording),
          post_events: parsePermission(permsRaw.post_events),
          input_monitoring: parsePermission(permsRaw.input_monitoring),
          microphone: parsePermission(permsRaw.microphone),
        }
      : accessibility !== null
        ? { accessibility, screen_recording: null, post_events: null, input_monitoring: null, microphone: null }
        : undefined;
    accessibility,
    ...(permissions !== undefined ? { permissions } : {}),
/** 请求系统权限（弹授权框：辅助功能 / 录屏 / 输入监听 / 事件投递 / 麦克风），返回请求后的状态。 */
export async function requestCuaPermissions(): Promise<CuaPermissions> {
  const raw = await apiPost<unknown>('/cua/permissions/request', {});
  const value = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  return {
    accessibility: parsePermission(value.accessibility),
    screen_recording: parsePermission(value.screen_recording),
    post_events: parsePermission(value.post_events),
    input_monitoring: parsePermission(value.input_monitoring),
    microphone: parsePermission(value.microphone),
  };
}

/** 当前缺的关键权限（启动前要补的）：辅助功能 / 屏幕录制。 */
export function cuaMissingPermissions(status: CuaStatus): Array<'accessibility' | 'screen_recording'> {
  const perms = status.permissions;
  const missing: Array<'accessibility' | 'screen_recording'> = [];
  if ((perms?.accessibility ?? status.accessibility) === false) missing.push('accessibility');
  if (perms?.screen_recording === false) missing.push('screen_recording');
  return missing;
}

 * 该路线开不起来的原因（undefined = 可以开始）：插件没开、指令模式模型没配、asr 路线本机语音模型没就绪、
  const perms = status.permissions;
  if (!status.enabled) return '「指令操作」（cua）没有开启：在设置里打开后再试';
  if (!status.llmConfigured) return reason ?? '指令模式模型未配置 API Key';
  if ((perms?.accessibility ?? status.accessibility) === false) {
    return '未授予「辅助功能」权限：到 系统设置 › 隐私与安全性 › 辅助功能 打开 CPM-o Desktop，然后重新打开应用';
  }
  if (perms?.screen_recording === false) {
    return '未授予「屏幕录制」权限：到 系统设置 › 隐私与安全性 › 屏幕录制 打开 CPM-o Desktop，然后重新打开应用';
  }
/** 动作 → 桌宠上显示的说法（服务端 label 缺省时的兜底）。 */
  // 指令操作（act 行命令 / 工具调用）
  click: '点击',
  double: '双击',
  move: '移动鼠标',
  drag: '拖动',
  scroll: '滚动',
  type: '输入文字',
  press: '按快捷键',
  hold: '按住',
  release: '松开',
  copy: '复制',
  focus: '定位输入框',
  open: '打开',
  wait: '等待',
  say: '提示',
  point: '指向',
  draw: '屏幕标注',
  find: '查找',
  check: '核验',
  inspect: '查看屏幕',
  done: '完成',
  note: '记录',
  /** 指令模式模型规划中（第一个动作到达前）。 */
  /** 模型用 say 给用户的一句提示。 */
  say?: string;
    view.say !== undefined ||
    case 'say': {
      const base = forCommand(view, event.commandId);
      return { ...base, say: nonEmpty(event.text) ?? '提示' };
    }
const CUA_KINDS: ReadonlySet<string> = new Set(['ready', 'speech_start', 'partial', 'command', 'planning', 'action', 'done', 'ask', 'say', 'error']);
  if (view.say !== undefined) return view.say;
/**
 * 当前界面语言（给 /ws/cua 的 locale 查询参数用）：优先 i18n store 的生效语言；store 取不到时回退
 * document.documentElement.lang → navigator.language（测试 / 无 DOM 环境均做可选链保护）；都没有返回 undefined。
 */
export function currentCuaLocale(): string | undefined {
  try {
    const locale: string | undefined = useLocaleStore.getState().locale;
    if (typeof locale === 'string' && locale !== '') return locale;
  } catch {
    // i18n store 不可用：走下面的回退
  }
  const docLang = typeof document !== 'undefined' ? document.documentElement?.lang : undefined;
  if (typeof docLang === 'string' && docLang !== '') return docLang;
  const navLang = typeof navigator !== 'undefined' ? navigator.language : undefined;
  return typeof navLang === 'string' && navLang !== '' ? navLang : undefined;
}

/** asr 路线 WS 地址：/ws/cua?locale=<界面语言>（locale 缺省取当前界面语言；拿不到就不带参数）。 */
export function cuaSocketUrl(
  location: { protocol: string; host: string } = window.location,
  locale: string | undefined = currentCuaLocale(),
): string {
  const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
  const query = locale !== undefined && locale !== '' ? `?${CUA_LOCALE_QUERY}=${encodeURIComponent(locale)}` : '';
  return `${protocol}://${location.host}${CUA_WS_PATH}${query}`;
}

  return new WebSocket(cuaSocketUrl()) as unknown as CuaSocket;
