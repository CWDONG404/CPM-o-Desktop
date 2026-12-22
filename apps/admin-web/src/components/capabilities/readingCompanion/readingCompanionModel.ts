/**
 * 浏览器伴读面板的视图模型（纯函数，无 React；面板与单测共用）：
 * - 连接状态：GET /reading-companion/status 的结果 → 一种连接状态。判定顺序（先命中先用）：读失败 → 插件不在 / 读不到；
 *   总开关关 → 未启用；端口被占 / 监听失败；扩展在线 → 已连接；还没开始监听 → 正在开启；近期在线过 → 正在重连（MV3 后台被回收）；其余 → 等扩展连入。
 * - 「启用浏览器伴读」一个开关（2026-12-04，用户反馈「没看到伴读插件在哪设置」）：一个动作同时写插件总开关 reading-companion.enabled
 *   与前台三个伴读工具的开关 o5-adapter.readingCompanionEnabled（两个键仍是事实源，能力页 page_read 行照样能单独改）。
 *   开关的选中态跟插件总开关走（与连接状态一致）；两项只开了一项时给「半开」状态与一键补全；被配置文件锁住的键不写。
 */
import type { ReadingCompanionStatus } from '@cpmo/protocol';
import { isReadingCompanionUnavailable } from '../../../api/readingCompanion';

export type ReadingCompanionView =
  | { kind: 'loading' }
  | { kind: 'unavailable' }
  | { kind: 'loadFailed'; reason: string }
  | { kind: 'off' }
  | { kind: 'starting'; port: number }
  | { kind: 'waiting'; port: number }
  | { kind: 'connected'; port: number; browser?: string; extensionVersion?: string }
  | { kind: 'reconnecting'; port: number }
  | { kind: 'portInUse'; port: number }
  | { kind: 'listenFailed'; port: number };

export type ReadingCompanionViewKind = ReadingCompanionView['kind'];

/** 状态点的语义色：ok 绿 / warning 橙（要等或要你处理）/ critical 红（起不来）/ muted 灰（关着或无从谈起）。 */
export type ReadingCompanionTone = 'ok' | 'warning' | 'critical' | 'muted';

export interface ReadingCompanionViewInput {
  status?: ReadingCompanionStatus;
  error?: unknown;
}

export function readingCompanionView({ status, error }: ReadingCompanionViewInput): ReadingCompanionView {
  if (status === undefined) {
    if (error !== null && error !== undefined) {
      return isReadingCompanionUnavailable(error) ? { kind: 'unavailable' } : { kind: 'loadFailed', reason: error instanceof Error ? error.message : String(error) };
    }
    return { kind: 'loading' };
  }
  const { port } = status;
  if (!status.enabled) return { kind: 'off' };
  if (status.listenError === 'port_in_use') return { kind: 'portInUse', port };
  if (status.listenError === 'listen_failed') return { kind: 'listenFailed', port };
  if (status.connected) {
    const browser = browserShortName(status.browser);
    return {
      kind: 'connected',
      port,
      ...(browser !== undefined ? { browser } : {}),
      ...(status.extensionVersion !== undefined && status.extensionVersion !== '' ? { extensionVersion: status.extensionVersion } : {}),
    };
  }
  if (!status.listening) return { kind: 'starting', port };
  if (status.recentlyAlive) return { kind: 'reconnecting', port };
  return { kind: 'waiting', port };
}

const TONES: Readonly<Record<ReadingCompanionViewKind, ReadingCompanionTone>> = {
  loading: 'muted',
  unavailable: 'muted',
  off: 'muted',
  loadFailed: 'warning',
  starting: 'warning',
  waiting: 'warning',
  reconnecting: 'warning',
  portInUse: 'warning',
  listenFailed: 'critical',
  connected: 'ok',
};

export function toneOf(kind: ReadingCompanionViewKind): ReadingCompanionTone {
  return TONES[kind];
}

/** 状态点要不要呼吸（在等一个会自己变化的事件：开启监听 / 扩展连入 / 重连）。 */
export function isPending(kind: ReadingCompanionViewKind): boolean {
  return kind === 'starting' || kind === 'waiting' || kind === 'reconnecting';
}

/** 装扩展三步：总开关开着、扩展还没连上过（在线 / 重连中的不再提示）。 */
export function showInstallGuide(kind: ReadingCompanionViewKind): boolean {
  return kind === 'starting' || kind === 'waiting' || kind === 'portInUse' || kind === 'listenFailed';
}

/**
 * 扩展 hello 带的 UA（或服务端已摘好的短名）→ 浏览器短名。Chromium 系 UA 都带 Chrome/，先认更具体的；
 * 认不出且本身就短（服务端已摘要，如「Chrome 131」）就原样用，太长的整串 UA 不上界面。
 */
export function browserShortName(ua: string | undefined): string | undefined {
  const text = ua?.trim() ?? '';
  if (text === '') return undefined;
  if (/\bEdg(?:e|A|iOS)?\//.test(text)) return 'Edge';
  if (/\bOPR\//.test(text)) return 'Opera';
  if (/\bVivaldi\//.test(text)) return 'Vivaldi';
  if (/\bYaBrowser\//.test(text)) return 'Yandex';
  if (/\bBrave\b/i.test(text)) return 'Brave';
  if (/\bChromium\//.test(text)) return 'Chromium';
  if (/\bChrome\//.test(text)) return 'Chrome';
  return text.length <= 24 ? text : undefined;
}

// ─── 「启用浏览器伴读」：一个开关写两个键 ─────────────────────────────────────

/** 一次配置写入（某配置面的一个布尔键）。 */
export interface CompanionWrite {
  namespace: string;
  key: string;
  value: boolean;
}

/** 插件总开关（监听端口、等扩展连入）。 */
export const COMPANION_MASTER_KEY = { namespace: 'reading-companion', key: 'enabled' } as const;
/** 前台三个伴读工具（page_read / page_highlight / page_tour）共用的开关。 */
export const COMPANION_TOOLS_KEY = { namespace: 'o5-adapter', key: 'readingCompanionEnabled' } as const;

export interface CompanionSwitchInput {
  /** 插件总开关的配置值（还没取到 / 不是布尔为 undefined）。 */
  master: boolean | undefined;
  /** 前台工具开关的配置值（还没取到 / 语音模型面不在为 undefined：只看总开关）。 */
  tools: boolean | undefined;
  /** 总开关被配置文件锁住时的提示（没锁为 undefined）。 */
  masterLock?: string;
  /** 前台工具开关被配置文件锁住时的提示。 */
  toolsLock?: string;
}

/**
 * - loading：总开关还没取到；
 * - off / on：两项都关 / 都开（前台工具开关取不到时只看总开关）；
 * - toolsOff：伴读开着，但前台三个工具关着（语音模型用不上）；
 * - masterOff：前台工具开着，但伴读没开（工具只会回「未启用」）。
 */
export type CompanionSwitchKind = 'loading' | 'off' | 'on' | 'toolsOff' | 'masterOff';

export interface CompanionSwitchState {
  kind: CompanionSwitchKind;
  /** 开关的选中态（= 插件总开关，与连接状态一致）。 */
  checked: boolean;
  /** 开关不可点（总开关还没取到，或被配置文件锁住）。 */
  disabled: boolean;
  /** 开关不可点的原因（配置文件锁定提示）。 */
  lock?: string;
  /** 半开时「一键补全」要写的（两项都打开；锁住的不写）；不是半开、或要写的都被锁住 → 空。 */
  fix: CompanionWrite[];
  /** 半开、但补全要改的键被配置文件锁住：给这条提示代替按钮。 */
  fixLock?: string;
}

/** 开关切到 on：两项里值不同、且没被锁的键（打开时先总开关后工具，关掉时先工具后总开关；工具开关取不到时不写它）。 */
export function companionWrites(input: CompanionSwitchInput, on: boolean): CompanionWrite[] {
  const master: CompanionWrite | undefined = input.master !== on && input.masterLock === undefined ? { ...COMPANION_MASTER_KEY, value: on } : undefined;
  const tools: CompanionWrite | undefined = input.tools !== undefined && input.tools !== on && input.toolsLock === undefined ? { ...COMPANION_TOOLS_KEY, value: on } : undefined;
  const ordered = on ? [master, tools] : [tools, master];
  return ordered.filter((write): write is CompanionWrite => write !== undefined);
}

export function companionSwitchState(input: CompanionSwitchInput): CompanionSwitchState {
  const { master, tools, masterLock, toolsLock } = input;
  const lock = masterLock !== undefined ? { lock: masterLock } : {};
  if (master === undefined) return { kind: 'loading', checked: false, disabled: true, fix: [], ...lock };
  const kind: CompanionSwitchKind = tools === undefined || tools === master ? (master ? 'on' : 'off') : master ? 'toolsOff' : 'masterOff';
  const partial = kind === 'toolsOff' || kind === 'masterOff';
  const fix = partial ? companionWrites(input, true) : [];
  // 半开、却一项都写不了：要补的那一项被锁住了
  const blocked = kind === 'toolsOff' ? toolsLock : kind === 'masterOff' ? masterLock : undefined;
  return {
    kind,
    checked: master,
    disabled: masterLock !== undefined,
    fix,
    ...lock,
    ...(partial && fix.length === 0 && blocked !== undefined ? { fixLock: blocked } : {}),
  };
}

/** 状态点语义色 → 设置行的状态点（SettingRow.status）。 */
export function rowStatusOf(tone: ReadingCompanionTone): 'ok' | 'warn' | 'fail' | 'off' {
  return tone === 'ok' ? 'ok' : tone === 'warning' ? 'warn' : tone === 'critical' ? 'fail' : 'off';
}
