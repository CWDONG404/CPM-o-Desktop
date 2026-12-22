/**
 * 系统提示行与空会话原因（01-04）：
 * - noticeKindOf：按服务端原文前缀认出链路报错的类别（原文取自 core interaction-bridge / rotation-host / configurable 的真实措辞），
 *   授权 / 提问留痕归 prompt，认不出的归 other；
 * - NoticeLine：链路报错 = 一句人话 +「详情」（原文默认收起，不把配置键 / 本机路径直接摊在对话里）；prompt / other 照原文；
 * - replayFailureOf / failureSettingsPath：空会话取第一条认得出的报错定类别、原文全给；「去设置」按类别落到对口的设置项。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it } from 'vitest';
import { NoticeLine, noticeKindOf, type NoticeKind } from '../src/components/workspace/ActivityParts';
import { ReplayEmptyState, failureSettingsPath, replayFailureOf } from '../src/components/replay/ReplayEmptyState';
import { O5_SETTINGS_PATH, O5_TLS_SETTINGS_PATH } from '../src/store/voiceLink';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN');
const LOCAL_PATH = '/Users/someone/voices/ref.wav';
const SAMPLES: Array<[string, NoticeKind]> = [
  ['语音模型未配置：请在「设置 › 模型与端点 › 前台语音模型」填写模型端点（MiniCPM-o 5.5 backend WebSocket 地址）后重新开始会话。', 'unconfigured'],
  [`语音模型配置有误：参考音频读不出来：${LOCAL_PATH}（ENOENT）`, 'misconfigured'],
  ['会话切换失败：语音模型配置有误：参考音频读不出来。改好后重新开始会话。', 'misconfigured'],
  ['连不上语音模型：connect ECONNREFUSED 10.0.0.1:7029（请确认端点地址与网络）', 'unreachable'],
  ['与语音模型的连接已断开（code=1006）', 'closed'],
  ['语音模型关闭了会话：worker_busy。提示：语音模型忙', 'closed'],
  ['会话切换失败，语音模型连接已断开：timeout（请重新开始会话；这次整理好的记忆可在回放页「切换记录」里查看）', 'switchFailed'],
  ['切换连接关闭（1006）：abnormal', 'switchFailed'],
  ['增量交接失败：fetch failed', 'switchFailed'],
  ['语音模型通道被占用：已有进行中的语音会话，请先结束它再开始。', 'busy'],
  ['语音会话依赖的服务未就绪（o5-adapter/brain/fork/task-session），请检查启动日志。', 'unavailable'],
  ['「会话接入」已停用（interaction.enabled=false，可在配置页重新启用）', 'disabled'],
  ['【授权请求】要替你发一封邮件；send_email', 'prompt'],
  ['【后台提问】订周三还是周四？', 'prompt'],
  ['语音模型短暂断开，已自动重连', 'other'],
];

beforeEach(() => seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' }));

describe('noticeKindOf', () => {
  it.each(SAMPLES)('%s → %s', (text, kind) => {
    expect(noticeKindOf(text)).toBe(kind);
  });
});

describe('NoticeLine', () => {
  it('链路报错：一句人话 +「详情」，原文（含本机路径）默认收起', () => {
    const html = renderToStaticMarkup(<NoticeLine text={SAMPLES[1]![0]} />);
    expect(html).toContain(zh.replay.notice.kinds.misconfigured);
    expect(html).toContain(`aria-expanded="false"`);
    expect(html).toContain(`>${zh.replay.notice.details}<`);
    expect(html).not.toContain(LOCAL_PATH);
    expect(html).toContain('data-notice-kind="misconfigured"');
  });

  it('授权 / 提问留痕与认不出的提示：照原文，不出「详情」', () => {
    for (const text of [SAMPLES[12]![0], SAMPLES[14]![0]]) {
      const html = renderToStaticMarkup(<NoticeLine text={text} />);
      expect(html).toContain(text);
      expect(html).not.toContain(zh.replay.notice.details);
    }
  });
});

describe('空会话的原因与下一步', () => {
  it('第一条认得出的报错定类别（根因在前），原文按顺序全给；授权 / 提问留痕不算；没有提示 = undefined', () => {
    const failure = replayFailureOf([{ text: SAMPLES[14]![0] }, { text: SAMPLES[3]![0] }, { text: SAMPLES[4]![0] }, { text: SAMPLES[12]![0] }]);
    expect(failure?.kind).toBe('unreachable');
    expect(failure?.raw).toBe([SAMPLES[14]![0], SAMPLES[3]![0], SAMPLES[4]![0]].join('\n'));
    expect(replayFailureOf([{ text: SAMPLES[14]![0] }])).toEqual({ kind: undefined, raw: SAMPLES[14]![0] });
    expect(replayFailureOf([])).toBeUndefined();
    expect(replayFailureOf([{ text: SAMPLES[13]![0] }])).toBeUndefined();
  });

  it('「去设置」的落点：端点类 → 语音模型端点；证书问题 → 跳过 TLS 校验；会话接入停用 → 它的启用开关；占用 / 依赖未就绪不给', () => {
    expect(failureSettingsPath({ kind: 'unconfigured', raw: '' })).toBe(O5_SETTINGS_PATH);
    expect(failureSettingsPath({ kind: 'misconfigured', raw: '' })).toBe(O5_SETTINGS_PATH);
    expect(failureSettingsPath({ kind: 'unreachable', raw: SAMPLES[3]![0] })).toBe(O5_SETTINGS_PATH);
    expect(failureSettingsPath({ kind: 'unreachable', raw: '连不上语音模型：self-signed certificate in certificate chain' })).toBe(O5_TLS_SETTINGS_PATH);
    expect(failureSettingsPath({ kind: 'disabled', raw: '' })).toBe('/settings?ns=interaction&field=enabled');
    expect(failureSettingsPath({ kind: 'busy', raw: '' })).toBeUndefined();
    expect(failureSettingsPath({ kind: 'unavailable', raw: '' })).toBeUndefined();
    expect(failureSettingsPath({ kind: undefined, raw: '' })).toBeUndefined();
  });

  it('依赖未就绪：不给「开始新会话」（重开也一样），只给原因与详情', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ReplayEmptyState notices={[{ text: SAMPLES[10]![0] }]} />
      </MemoryRouter>,
    );
    expect(html).toContain(zh.replay.notice.kinds.unavailable);
    expect(html).toContain(zh.replay.empty.next.unavailable);
    expect(html).not.toContain(zh.replay.empty.newSession);
    expect(html).not.toContain(zh.common.goSettings);
    expect(html).toContain(`>${zh.replay.notice.details}<`);
  });
});
