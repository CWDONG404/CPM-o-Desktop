/**
 * 模型状态灯（纯函数，无 React；已保存列表 SavedModelList / MoreModelsSection 与单测共用）。
 *
 * 状态只来自真实数据，不做模拟：
 * 1. 手动「测试连接」的结果在 CHECK_OVERRIDE_MS（10s）内优先显示：通 → 绿「连通 · 120ms」；不通 → 红「连接失败」+ 服务端 detail；
 * 2. 前台卡另看会话链路（useVoiceLink）：已连接 → 绿「已连接」；连接中 → 「连接中」；连不上 → 红「连不上」+ 原因；
 * 3. 其余按就绪体检（/health/precheck）该项：off → 灰「未开启」；fail → 红「缺配置」；warn → 黄「待处理」；ok → 绿「已就绪」，
 *    detail 与 action（深链 + 按钮文案）原样带出；
 * 4. 体检还没到 / 没有该项 → 「检查中」。
 * 文案由调用方传入当前语言的 settings.modelsPanel.status。
 */
import type { ConfigCheckResult, HealthPrecheckItem } from '../../../types/api';
import type { VoiceLinkInfo } from '../../../store/voiceLink';
import type { Messages } from '../../../i18n/messages';

export type ModelCardTone = 'ok' | 'warn' | 'fail' | 'off' | 'checking';

export interface ModelCardState {
  tone: ModelCardTone;
  /** 短状态词（已就绪 / 缺配置 / 连通 · 120ms …）。 */
  text: string;
  /** 一句话明细（体检 detail / 测试连接 detail / 链路失败原因）。 */
  detail?: string;
  /** 处置深链（体检 action.href）。 */
  href?: string;
  actionLabel?: string;
  /** 判定来源（单测与 data-* 属性用）。 */
  source: 'check' | 'link' | 'precheck' | 'none';
}

export type StatusText = Messages['settings']['modelsPanel']['status'];

/** 手动测试连接结果覆盖显示的时长（ms）。 */
export const CHECK_OVERRIDE_MS = 10_000;

/** 带客户端收到时刻的检测结果（服务端 checkedAt 可能与浏览器时钟有偏差，用本地时刻算 10s）。 */
export interface StampedCheck {
  result: ConfigCheckResult;
  /** 浏览器收到结果的 Date.now()。 */
  at: number;
}

export interface CardStateInput {
  /** 体检里该卡对应的项（o5-adapter / brain / asr / embedding …）；体检没到或没有该项 → undefined。 */
  precheck?: HealthPrecheckItem;
  /** 最近一次手动测试连接（容器只在 10s 内传入，也可自己传 now 判定）。 */
  check?: StampedCheck;
  /** 会话链路（只有前台卡传）。 */
  link?: Pick<VoiceLinkInfo, 'state' | 'reason'>;
  /** 当前时刻（缺省 Date.now()；单测注入）。 */
  now?: number;
}

/** 体检状态 → 灯色（off 标记优先于 status）。 */
export function precheckTone(item: Pick<HealthPrecheckItem, 'status' | 'off'>): ModelCardTone {
  if (item.off === true) return 'off';
  return item.status;
}

/** 手动检测结果是否仍在覆盖窗口内。 */
export function checkIsRecent(check: StampedCheck | undefined, now: number = Date.now()): boolean {
  return check !== undefined && now - check.at >= 0 && now - check.at < CHECK_OVERRIDE_MS;
}

export function deriveCardState(input: CardStateInput, t: StatusText): ModelCardState {
  const now = input.now ?? Date.now();
  if (checkIsRecent(input.check, now)) {
    const result = input.check!.result;
    return result.ok
      ? { tone: 'ok', text: t.checkOk(result.latencyMs), detail: result.detail, source: 'check' }
      : { tone: 'fail', text: t.checkFailed, detail: result.detail, source: 'check' };
  }
  const link = input.link;
  if (link !== undefined) {
    if (link.state === 'connected') return { tone: 'ok', text: t.connected, source: 'link' };
    if (link.state === 'connecting') return { tone: 'checking', text: t.connecting, source: 'link' };
    if (link.state === 'failed') return { tone: 'fail', text: t.linkFailed, ...(link.reason !== undefined ? { detail: link.reason } : {}), source: 'link' };
  }
  const item = input.precheck;
  if (item === undefined) return { tone: 'checking', text: t.checking, source: 'none' };
  const tone = precheckTone(item);
  const text = tone === 'off' ? t.off : tone === 'fail' ? t.missing : tone === 'warn' ? t.pending : t.ready;
  return {
    tone,
    text,
    detail: item.detail,
    ...(item.action !== undefined ? { href: item.action.href, actionLabel: item.action.label } : {}),
    source: 'precheck',
  };
}

/** 体检结果里按 key 取一项。 */
export function precheckItem(items: readonly HealthPrecheckItem[] | undefined, key: string): HealthPrecheckItem | undefined {
  return items?.find((item) => item.key === key);
}

/** 行状态点（compact SettingRow 的 status 词表）：checking 没有对应的点色，归 neutral。 */
export type RowStatus = 'ok' | 'warn' | 'fail' | 'off' | 'neutral';

export function toneToStatus(tone: ModelCardTone): RowStatus {
  return tone === 'checking' ? 'neutral' : tone;
}
