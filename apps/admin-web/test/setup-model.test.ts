/**
 * 就绪清单模型：体检结果 → 清单行（状态 / 落点 / 按钮文案）与一句话摘要；文案由传入的文案包决定（zh-CN 基准 + en 换语言）。
 */
import { describe, expect, it } from 'vitest';
import { SETUP_ESSENTIALS, deriveSetupSummary, describeSetupSummary, setupStateLabel } from '../src/components/setup/setupModel';
import { en } from '../src/i18n/messages/en';
import { zhCN } from '../src/i18n/messages/zh-CN';
import type { HealthPrecheckItem } from '../src/types/api';

const item = (key: string, status: HealthPrecheckItem['status'], extra: Partial<HealthPrecheckItem> = {}): HealthPrecheckItem => ({
  key,
  label: key,
  status,
  detail: `${key} detail`,
  ...extra,
});

describe('SETUP_ESSENTIALS', () => {
  it('纯数据：每项都有对应的文案键，且不写死标题 / 说明', () => {
    for (const essential of SETUP_ESSENTIALS) {
      expect(zhCN.setup.essentials[essential.messageKey], essential.key).toBeDefined();
      expect(en.setup.essentials[essential.messageKey], essential.key).toBeDefined();
      expect(essential).not.toHaveProperty('title');
      expect(essential).not.toHaveProperty('why');
    }
    expect(SETUP_ESSENTIALS.map((essential) => essential.key)).toEqual(['o5-adapter', 'brain', 'asr', 'embedding', 'perception-kws', 'executor']);
  });
});

describe('deriveSetupSummary', () => {
  it('未加载：全 unknown、不可开始、摘要说在检查', () => {
    const summary = deriveSetupSummary(undefined, zhCN.setup);
    expect(summary.loaded).toBe(false);
    expect(summary.rows).toHaveLength(SETUP_ESSENTIALS.length);
    expect(summary.rows.every((row) => row.state === 'unknown')).toBe(true);
    expect(summary.rows.every((row) => row.detail === '正在读取体检结果…')).toBe(true);
    expect(summary.readyToStart).toBe(false);
    expect(summary.attention).toEqual([]);
    expect(describeSetupSummary(summary, zhCN.setup)).toBe('正在检查就绪状态…');
  });

  it('必需项缺失：不可开始；行用服务端 action，没有 action 时用本地兜底深链', () => {
    const summary = deriveSetupSummary(
      [
        item('o5-adapter', 'fail', { action: { label: '去设置', href: '/settings?ns=o5-adapter&field=backendWsUrl' } }),
        item('brain', 'fail'),
        item('asr', 'ok', { off: true, action: { label: '去开启', href: '/settings?ns=asr&field=enabled' } }),
        item('embedding', 'warn'),
      ],
      zhCN.setup,
    );
    expect(summary.readyToStart).toBe(false);
    const o5 = summary.rows.find((row) => row.key === 'o5-adapter')!;
    expect(o5.state).toBe('fail');
    expect(o5.href).toBe('/settings?ns=o5-adapter&field=backendWsUrl');
    expect(o5.required).toBe(true);
    expect(o5.title).toBe('语音模型（MiniCPM-o 5.5）');
    expect(o5.why).toBe('语音会话的对话模型，没有它无法开始说话');
    const brain = summary.rows.find((row) => row.key === 'brain')!;
    expect(brain.href).toBe('/settings?ns=brain&field=endpoint');
    expect(brain.actionLabel).toBe('去设置');
    const asr = summary.rows.find((row) => row.key === 'asr')!;
    expect(asr.state).toBe('off');
    expect(asr.actionLabel).toBe('去开启');
    const embedding = summary.rows.find((row) => row.key === 'embedding')!;
    expect(embedding.state).toBe('warn');
    expect(embedding.actionLabel).toBe('去设置');
    // 体检没返回的项：unknown + 本地说明
    const executor = summary.rows.find((row) => row.key === 'executor')!;
    expect(executor.state).toBe('unknown');
    expect(executor.detail).toBe('体检没有返回这一项（对应插件未装载）');
    // 待处理 = fail / warn（off 不算问题；体检没返回的项算 unknown 也不算）
    expect(summary.attention.map((row) => row.key)).toEqual(['o5-adapter', 'brain', 'embedding']);
    expect(describeSetupSummary(summary, zhCN.setup)).toBe('还不能开始：语音模型（MiniCPM-o 5.5）、任务模型未就绪');
  });

  it('必需项就绪 + 推荐项关闭：可开始、无待处理、摘要给就绪计数', () => {
    const summary = deriveSetupSummary(
      [
        item('o5-adapter', 'ok'),
        item('brain', 'ok'),
        item('asr', 'ok', { off: true }),
        item('embedding', 'ok'),
        item('perception-kws', 'warn', { off: true }),
        item('executor', 'ok'),
      ],
      zhCN.setup,
    );
    expect(summary.readyToStart).toBe(true);
    expect(summary.attention).toEqual([]);
    expect(summary.okCount).toBe(4);
    expect(summary.total).toBe(6);
    expect(describeSetupSummary(summary, zhCN.setup)).toBe('必需项已就绪，4/6 项可用');
    expect(summary.rows.find((row) => row.key === 'o5-adapter')!.actionLabel).toBe('看配置');
  });

  it('可开始但有推荐项待处理：摘要点名', () => {
    const summary = deriveSetupSummary([item('o5-adapter', 'ok'), item('brain', 'ok'), item('embedding', 'warn'), item('executor', 'fail')], zhCN.setup);
    expect(summary.readyToStart).toBe(true);
    expect(describeSetupSummary(summary, zhCN.setup)).toBe('可以开始；Embedding（记忆检索）、子智能体（三方 CLI）待处理');
  });

  it('换成 en 文案包：标题 / 兜底按钮 / 摘要全部换英文，状态与落点不变；服务端给的 action.label 与 detail 原样保留', () => {
    const items = [
      item('o5-adapter', 'fail', { action: { label: 'Open settings', href: '/settings?ns=o5-adapter&field=backendWsUrl' }, detail: 'server detail' }),
      item('brain', 'fail'),
      item('asr', 'ok', { off: true }),
    ];
    const zh = deriveSetupSummary(items, zhCN.setup);
    const english = deriveSetupSummary(items, en.setup);
    expect(english.rows.map((row) => [row.key, row.state, row.href])).toEqual(zh.rows.map((row) => [row.key, row.state, row.href]));
    const o5 = english.rows.find((row) => row.key === 'o5-adapter')!;
    expect(o5.title).toBe('Voice model (MiniCPM-o 5.5)');
    expect(o5.actionLabel).toBe('Open settings');
    expect(o5.detail).toBe('server detail');
    expect(english.rows.find((row) => row.key === 'brain')!.actionLabel).toBe('Open settings');
    expect(english.rows.find((row) => row.key === 'asr')!.actionLabel).toBe('Turn on');
    expect(english.rows.find((row) => row.key === 'executor')!.detail).toBe('Not reported by the readiness check (the matching plugin is not loaded)');
    expect(describeSetupSummary(english, en.setup)).toBe('Cannot start yet: Voice model (MiniCPM-o 5.5), Task model are not ready');
    expect(describeSetupSummary(deriveSetupSummary(undefined, en.setup), en.setup)).toBe('Checking readiness…');
    const ready = deriveSetupSummary([item('o5-adapter', 'ok'), item('brain', 'ok'), item('embedding', 'warn')], en.setup);
    expect(describeSetupSummary(ready, en.setup)).toBe('Ready to start; Embedding (memory retrieval) needs attention');
    const calm = deriveSetupSummary([item('o5-adapter', 'ok'), item('brain', 'ok')], en.setup);
    expect(describeSetupSummary(calm, en.setup)).toBe('Required items ready, 2/6 available');
    // 英文行文案不残留中文
    for (const row of english.rows) expect(`${row.title}${row.why}${row.actionLabel}`, row.key).not.toMatch(/[一-龥]/);
  });
});

describe('deriveSetupSummary · 前台协议', () => {
  it('voiceDialect=gpt-live：语音模型行写「语音模型（GPT-Live）」，状态 / 落点不变；阻塞摘要跟着换名；其它协议 / 缺省仍是 MiniCPM-o 5.5', () => {
    const items = [item('o5-adapter', 'fail'), item('brain', 'ok')];
    const live = deriveSetupSummary(items, zhCN.setup, { voiceDialect: 'gpt-live' });
    const o5 = deriveSetupSummary(items, zhCN.setup, { voiceDialect: 'semantic-v3' });
    const voiceOf = (summary: ReturnType<typeof deriveSetupSummary>) => summary.rows.find((row) => row.key === 'o5-adapter')!;
    expect(voiceOf(live)).toMatchObject({ title: '语音模型（GPT-Live）', why: zhCN.setup.o5AdapterGptLive.why, state: 'fail', href: '/settings?ns=o5-adapter&field=backendWsUrl' });
    expect(voiceOf(o5).title).toBe('语音模型（MiniCPM-o 5.5）');
    expect(voiceOf(deriveSetupSummary(items, zhCN.setup)).title).toBe('语音模型（MiniCPM-o 5.5）');
    expect(describeSetupSummary(live, zhCN.setup)).toContain('语音模型（GPT-Live）');
    // 其余行不受影响
    expect(live.rows.filter((row) => row.key !== 'o5-adapter').map((row) => row.title)).toEqual(o5.rows.filter((row) => row.key !== 'o5-adapter').map((row) => row.title));
    expect(voiceOf(deriveSetupSummary(items, en.setup, { voiceDialect: 'gpt-live' })).title).toBe('Voice model (GPT-Live)');
  });
});

describe('setupStateLabel', () => {
  it('ok / unknown 用清单自己的词，off / warn / fail 用 common.status；按文案包换语言', () => {
    expect(setupStateLabel('ok', zhCN)).toBe('已就绪');
    expect(setupStateLabel('off', zhCN)).toBe('未开启');
    expect(setupStateLabel('warn', zhCN)).toBe('待处理');
    expect(setupStateLabel('fail', zhCN)).toBe('未配置');
    expect(setupStateLabel('unknown', zhCN)).toBe('未知');
    expect(setupStateLabel('ok', en)).toBe('Ready');
    expect(setupStateLabel('off', en)).toBe('Off');
    expect(setupStateLabel('fail', en)).toBe('Not configured');
    expect(setupStateLabel('unknown', en)).toBe('Unknown');
  });
});
