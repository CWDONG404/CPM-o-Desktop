/**
 * coding 前台状态行（球下面那行）：连接中的细分必须如实显示——网关排队时给「排队中（第 N 位，共 M 人，预计约 X）」，
 * 模型准备中给「模型准备中…」，而不是一律「正在连接…」。
 * - deriveVoiceOrbState 把 session.state 的 backendPhase / queuePosition / queueLength / queueEstimatedWaitSeconds
 *   结构化透出（connecting），页面据此用词表渲染；
 * - 网关没给的项不写（不出现「共 undefined 人」），估不出（0 秒）的预计也不写；
 * - preparing 与 queued 是两句话；中英各一遍（词表 shell.voiceLink，与状态条 / 会话标签同一套）。
 */
import { describe, expect, it } from 'vitest';
import { deriveVoiceOrbState, type VoiceOrbInput } from '../src/components/coding/VoiceOrb';
import { voiceStateText } from '../src/components/coding/voiceOrbText';
import { derivePetStatus } from '../src/pet/status';
import { getMessages } from '../src/i18n/messages';

/** coding 前台的一次「已连上、模型侧还没就绪」。 */
function orb(session: VoiceOrbInput['session'], overrides: Partial<VoiceOrbInput> = {}) {
  return deriveVoiceOrbState({
    connection: 'connected',
    connectionError: null,
    session,
    speaking: false,
    liveDelegations: 0,
    muted: false,
    micLevel: 0,
    following: false,
    ...overrides,
  });
}

const zh = getMessages('zh-CN');
const en = getMessages('en');

describe('deriveVoiceOrbState：连接中的细分透出来', () => {
  it('排队：位置 / 队列长度 / 预计等待都来自 session.state，原样透出', () => {
    const view = orb({ active: true, backendPhase: 'queued', queuePosition: 3, queueLength: 5, queueEstimatedWaitSeconds: 180 });
    expect(view.state).toBe('connecting');
    expect(view.connecting).toEqual({ phase: 'queued', queuePosition: 3, queueLength: 5, queueEstimatedWaitSeconds: 180 });
  });

  it('排队：网关只给了位置 / 一项都不给时降级，不补 undefined', () => {
    expect(orb({ active: true, backendPhase: 'queued', queuePosition: 2 }).connecting).toEqual({ phase: 'queued', queuePosition: 2 });
    expect(orb({ active: true, backendPhase: 'queued' }).connecting).toEqual({ phase: 'queued' });
  });

  it('preparing 与 queued 分开（不是同一个「正在连接」）', () => {
    expect(orb({ active: true, backendPhase: 'preparing' }).connecting).toEqual({ phase: 'preparing' });
    expect(voiceStateText('connecting', { phase: 'preparing' }, zh)).not.toBe(voiceStateText('connecting', { phase: 'queued', queuePosition: 3 }, zh));
  });

  it('已就绪时不带细分子段；桌宠状态条的原生文案不变', () => {
    expect(orb({ active: true }).connecting).toBeUndefined();
    const pet = derivePetStatus({
      connection: 'connected',
      connectionError: null,
      session: { active: true, backendPhase: 'queued', queuePosition: 3, queueLength: 5 },
      playing: false,
      liveDelegations: 0,
      muted: false,
      liveElsewhere: false,
    });
    expect(pet.label).toBe('排队中 · 第 3 位');
    expect(pet.connecting).toEqual({ phase: 'queued', queuePosition: 3, queueLength: 5 });
  });
});

describe('voiceStateText：状态行文案走词表', () => {
  it('从 session.state 到状态行：排队时写出第几位（现场形状：socket 已连、模型侧还在网关排队）', () => {
    const view = orb({ active: true, backendPhase: 'queued', queuePosition: 3, queueLength: 5, queueEstimatedWaitSeconds: 180 });
    expect(voiceStateText(view.state, view.connecting, zh)).toBe('排队中（第 3 位，共 5 人，预计约 3 分钟）');
    expect(voiceStateText(view.state, view.connecting, en)).toContain('position 3');
  });

  it('排队中：第几位、共几人、预计多久（中英）', () => {
    const full = { phase: 'queued', queuePosition: 3, queueLength: 5, queueEstimatedWaitSeconds: 180 } as const;
    expect(voiceStateText('connecting', full, zh)).toBe('排队中（第 3 位，共 5 人，预计约 3 分钟）');
    expect(voiceStateText('connecting', full, en)).toBe('Queued (position 3 of 5, about 3 min)');
  });

  it('缺项降级：没有队列长度就不写「共 N 人」，没有估算就不写预计，一项没有 → 排队中…', () => {
    expect(voiceStateText('connecting', { phase: 'queued', queuePosition: 3, queueEstimatedWaitSeconds: 45 }, zh)).toBe('排队中（第 3 位，预计约 45 秒）');
    expect(voiceStateText('connecting', { phase: 'queued', queuePosition: 3 }, zh)).toBe('排队中（第 3 位）');
    expect(voiceStateText('connecting', { phase: 'queued', queueLength: 6 }, zh)).toBe('排队中（共 6 人）');
    expect(voiceStateText('connecting', { phase: 'queued' }, zh)).toBe('排队中…');
    expect(voiceStateText('connecting', { phase: 'queued', queuePosition: 3, queueLength: 5 }, en)).toBe('Queued (position 3 of 5)');
    for (const text of [voiceStateText('connecting', { phase: 'queued', queuePosition: 3 }, zh), voiceStateText('connecting', { phase: 'queued' }, en)]) {
      expect(text).not.toContain('undefined');
    }
  });

  it('估算 0 秒（网关估不出）不写', () => {
    expect(voiceStateText('connecting', { phase: 'queued', queuePosition: 1, queueEstimatedWaitSeconds: 0 }, zh)).toBe('排队中（第 1 位）');
  });

  it('形状不对的进度（0 / 负数 / NaN）当没给：不写「第 0 位」「共 0 人」「约 NaN 秒」', () => {
    expect(voiceStateText('connecting', { phase: 'queued', queuePosition: 0, queueLength: 0, queueEstimatedWaitSeconds: Number.NaN }, zh)).toBe('排队中…');
    expect(voiceStateText('connecting', { phase: 'queued', queuePosition: -2, queueLength: -3, queueEstimatedWaitSeconds: -5 }, zh)).toBe('排队中…');
  });

  it('模型准备中 / 上下文处理中各有各的说法（中英）', () => {
    expect(voiceStateText('connecting', { phase: 'preparing' }, zh)).toBe('模型准备中…');
    expect(voiceStateText('connecting', { phase: 'preparing' }, en)).toBe('Preparing model…');
    expect(voiceStateText('connecting', { phase: 'switching' }, zh)).toBe('上下文长度已满，正在处理，输入已暂停…');
  });

  it('没有细分时用 voice.states 的短词', () => {
    expect(voiceStateText('connecting', undefined, zh)).toBe('正在连接…');
    expect(voiceStateText('connecting', undefined, en)).toBe('Connecting…');
    expect(voiceStateText('listening', undefined, zh)).toBe('在听');
  });
});
