/**
 * 自动化页「唤醒与人脸」引擎状态卡（pages/RulePerception + perceptionStatusModel）。
 *
 * 来由（0.2.58 用户反馈）：卡上唤醒词显示「运行中」、自己没下载过模型、喊「小助手」没反应——
 * 实际是模型随桌面版自带、引擎确实在跑，但会话外喊名字要桌宠开着「喊名字开始对话」（pet.wakeToTalk，默认关）并且武装上。
 * 这里钉住卡片把这几件事分开说清：
 * - 引擎标签是「已就绪」而不是「运行中」；桌面版说明模型随应用自带、不给下载命令；源码运行缺模型才给开发者命令；
 * - 显示当前唤醒词 +「修改」深链到 perception.keywords；
 * - 「喊名字开始对话」区块：开关（配置文件锁住时禁用 + 锁定说明）、此刻正在听 / 没开 / 开着没在听 / 桌宠没显示 / 引擎没跑 / 老服务端不知道；
 * - 浏览器里补一句没有桌宠窗口；服务端没有 pet.wakeToTalk 时不出这块；
 * - 桌面版人脸缺模型按「不可用」中性呈现（因许可不随包），唤醒词缺模型才是警示。
 * 本仓前端测试没有 DOM：renderToStaticMarkup + MemoryRouter；视图组件是纯 props（文案包显式传入——SSR 读不到 locale store 的运行时状态）。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    location: { protocol: 'http:', host: 'test.local', search: '' },
  };
});

import { DOWNLOAD_MODELS_COMMAND, PerceptionStatusBody, type PerceptionStatusBodyProps } from '../src/pages/RulePerception';
import {
  engineNote,
  engineTone,
  readKeywords,
  wakeTalkShowsConditions,
  wakeTalkState,
  wakeTalkTone,
  type PerceptionEngineStatusView,
  type PerceptionStatusView,
} from '../src/pages/perceptionStatusModel';
import { getMessages } from '../src/i18n/messages';

// 视图是纯 props：断言按 zh-CN 文案包写
const ZH = getMessages('zh-CN');

const READY: PerceptionEngineStatusView = { enabled: true, modelsPresent: true, missingModels: [], running: true };
const FACE_MISSING: PerceptionEngineStatusView = { enabled: true, modelsPresent: false, missingModels: ['face/det_500m.onnx', 'face/w600k_mbf.onnx'], running: false };

function status(partial: Partial<PerceptionStatusView> = {}): PerceptionStatusView {
  return { kws: READY, face: FACE_MISSING, galleryCount: 0, wakeFeed: { armed: false }, ...partial };
}

function render(props: Partial<PerceptionStatusBodyProps> & { wake?: PerceptionStatusBodyProps['wake'] | null } = {}): string {
  const { wake, ...rest } = props;
  const body: PerceptionStatusBodyProps = {
    text: ZH.automation.perception,
    where: ZH.pageSettings.where.perception,
    status: status(),
    desktop: true,
    keywords: ['小助手'],
    ...rest,
    ...(wake === null ? {} : { wake: wake ?? { enabled: false, petVisible: true } }),
  };
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <PerceptionStatusBody {...body} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** 静态标记里的纯文本（去标签、合并空白），断言整句文案用。 */
function textOf(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .replace(/ ([，。：；、）」]) ?/g, '$1')
    .replace(/([（「]) /g, '$1');
}

describe('perceptionStatusModel', () => {
  it('引擎状态：在跑 = ready；关着 = off；开着没跑 = degraded；桌面版人脸缺模型 = unavailable（不当降级报警）', () => {
    expect(engineTone('kws', READY, true)).toBe('ready');
    expect(engineTone('kws', { ...READY, running: false, enabled: false }, true)).toBe('off');
    expect(engineTone('kws', { ...READY, running: false, modelsPresent: false }, true)).toBe('degraded');
    expect(engineTone('face', FACE_MISSING, true)).toBe('unavailable');
    expect(engineTone('face', FACE_MISSING, false)).toBe('degraded');
  });

  it('引擎说明：桌面版唤醒词齐全 = 随应用自带；缺模型按桌面 / 源码分；关着指路；起不来带原因', () => {
    expect(engineNote('kws', READY, true)).toEqual({ kind: 'bundled' });
    expect(engineNote('kws', READY, false)).toEqual({ kind: 'none' });
    expect(engineNote('face', READY, true)).toEqual({ kind: 'none' });
    expect(engineNote('face', FACE_MISSING, true)).toEqual({ kind: 'missingDesktop', missing: FACE_MISSING.missingModels });
    expect(engineNote('face', FACE_MISSING, false)).toEqual({ kind: 'missingDev', missing: FACE_MISSING.missingModels });
    expect(engineNote('kws', { ...READY, enabled: false, running: false }, true)).toEqual({ kind: 'turnOn' });
    expect(engineNote('kws', { ...READY, running: false, detail: 'KWS 初始化失败' }, true)).toEqual({ kind: 'failed', detail: 'KWS 初始化失败' });
  });

  it('「喊名字开始对话」状态优先级：没开 > 引擎没跑 > 正在听 > 桌宠没显示 > 没在听 / 不知道', () => {
    const base = { wakeToTalk: true, kwsRunning: true, petVisible: true, armed: false as boolean | undefined };
    expect(wakeTalkState({ ...base, wakeToTalk: false, armed: true })).toBe('off');
    expect(wakeTalkState({ ...base, kwsRunning: false, armed: true })).toBe('kwsNotRunning');
    expect(wakeTalkState({ ...base, armed: true })).toBe('listening');
    // 浏览器里开着 /pet 预览也算在听（服务端说有一路在喂）
    expect(wakeTalkState({ ...base, petVisible: false, armed: true })).toBe('listening');
    expect(wakeTalkState({ ...base, petVisible: false })).toBe('petHidden');
    expect(wakeTalkState(base)).toBe('notListening');
    expect(wakeTalkState({ ...base, armed: undefined })).toBe('unknown');
    expect(wakeTalkTone('listening')).toBe('ok');
    expect(wakeTalkTone('off')).toBe('neutral');
    expect(wakeTalkTone('notListening')).toBe('warning');
    expect(wakeTalkShowsConditions('notListening')).toBe(true);
    expect(wakeTalkShowsConditions('listening')).toBe(false);
  });

  it('唤醒词：去空白、去重；不是字符串数组时为空', () => {
    expect(readKeywords({ fields: [{ key: 'keywords', value: [' 小助手 ', '管家', '小助手', '', 3] }] })).toEqual(['小助手', '管家']);
    expect(readKeywords({ fields: [{ key: 'keywords', value: 'x' }] })).toEqual([]);
    expect(readKeywords(undefined)).toEqual([]);
  });
});

describe('PerceptionStatusBody（引擎状态卡正文）', () => {
  it('桌面版、开关关着（默认）：已就绪 + 唤醒词 + 模型随应用自带 + 直说现在喊不会开始对话；不给下载命令', () => {
    const html = render();
    const text = textOf(html);
    expect(text).toContain('唤醒词检测（KWS）');
    expect(text).toContain('已就绪');
    expect(text).not.toContain('运行中');
    expect(text).toContain('唤醒词 「小助手」 修改');
    expect(html).toContain('settings=perception&amp;settingsField=keywords');
    expect(text).toContain('唤醒词模型随应用自带，不用另外下载。');
    expect(text).toContain('没开：现在喊「小助手」不会开始对话。');
    expect(text).toContain('打开后，桌宠显示着、又没有进行中的对话时就会听。');
    expect(html).toContain('data-state="off"');
    expect(html).toMatch(/class="[^"]*cpm-wake-to-talk-switch[^"]*"[^>]*aria-checked="false"|aria-checked="false"[^>]*class="[^"]*cpm-wake-to-talk-switch/);
    // 桌面版人脸：因许可不随包，中性「不可用」，不报「已降级」、不给开发者命令
    expect(text).toContain('人脸触发 不可用');
    expect(text).toContain('人脸模型因许可限制不随应用提供，所以用不了人脸触发。');
    expect(text).not.toContain('已降级');
    expect(html).not.toContain(DOWNLOAD_MODELS_COMMAND);
  });

  it('开着且服务端说有一路在喂：「桌宠正在听：喊「小助手」就开始对话。」，不补条件', () => {
    const html = render({ status: status({ wakeFeed: { armed: true } }), wake: { enabled: true, petVisible: true } });
    const text = textOf(html);
    expect(html).toContain('data-state="listening"');
    expect(text).toContain('桌宠正在听：喊「小助手」就开始对话。');
    expect(text).not.toContain('只在桌宠显示着');
  });

  it('开着但没在听：说明什么时候才听；多个唤醒词用「或」连起来', () => {
    const html = render({ keywords: ['小助手', '管家'], wake: { enabled: true, petVisible: true } });
    const text = textOf(html);
    expect(html).toContain('data-state="notListening"');
    expect(text).toContain('开着，但现在没有在听。');
    expect(text).toContain('只在桌宠显示着、没有进行中的对话、有麦克风权限时听；对话中喊唤醒词不会另开对话。');
    expect(text).toContain('唤醒词 「小助手」、「管家」 修改');
    expect(text).not.toContain('浏览器里没有桌宠窗口');
    const off = textOf(render({ keywords: ['小助手', '管家', '阿福'] }));
    expect(off).toContain('没开：现在喊「小助手」、「管家」或「阿福」不会开始对话。');
  });

  it('桌宠没显示 / 唤醒词引擎没在跑：各自直说为什么叫不醒', () => {
    expect(textOf(render({ wake: { enabled: true, petVisible: false } }))).toContain('开着，但桌宠现在没有显示，所以没有在听。');
    const stopped = render({ status: status({ kws: { ...READY, enabled: false, running: false } }), wake: { enabled: true, petVisible: true } });
    expect(stopped).toContain('data-state="kwsNotRunning"');
    expect(textOf(stopped)).toContain('开着，但唤醒词检测没在运行，喊名字叫不醒。');
    expect(textOf(stopped)).toContain('已关闭');
    expect(stopped).toContain('settingsField=kwsEnabled');
  });

  it('老服务端（状态里没有 wakeFeed）：只讲条件，不下「正在听 / 没在听」的结论', () => {
    const html = render({ status: status({ wakeFeed: undefined }), wake: { enabled: true, petVisible: true } });
    const text = textOf(html);
    expect(html).toContain('data-state="unknown"');
    expect(text).toContain('开着：桌宠显示着、又没有进行中的对话时，喊「小助手」就开始对话。');
    expect(text).not.toContain('正在听');
  });

  it('配置文件锁住 pet.wakeToTalk：开关禁用，外层挂锁定说明', () => {
    const html = render({ wake: { enabled: false, petVisible: true, lock: '「喊名字开始对话」由 config.json 提供' } });
    expect(html).toContain('cpm-wake-to-talk-lock');
    expect(html).toMatch(/cpm-wake-to-talk-switch[^"]*ant-switch-disabled|ant-switch-disabled[^"]*cpm-wake-to-talk-switch/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*cpm-wake-to-talk-switch/);
    const free = render();
    expect(free).not.toContain('cpm-wake-to-talk-lock');
    expect(free).not.toMatch(/<button[^>]*disabled=""[^>]*cpm-wake-to-talk-switch/);
  });

  it('浏览器里（非桌面客户端）：缺模型给开发者下载命令、不说随应用自带；没在听时补一句没有桌宠窗口', () => {
    const html = render({ desktop: false, wake: { enabled: true, petVisible: true } });
    const text = textOf(html);
    expect(text).not.toContain('随应用自带');
    expect(text).toContain('开发者在项目根目录运行下面的命令下载');
    expect(html).toContain(DOWNLOAD_MODELS_COMMAND);
    expect(text).toContain('人脸触发 已降级');
    expect(text).toContain('浏览器里没有桌宠窗口；打开 /pet 预览时那一页会听。');
  });

  it('桌面版唤醒词模型缺失（随包补齐失败）：警示 + 重启补齐 / 重装，不给下载命令', () => {
    const html = render({ status: status({ kws: { enabled: true, modelsPresent: false, missingModels: ['kws/tokens.txt'], running: false } }) });
    const text = textOf(html);
    expect(text).toContain('唤醒词检测（KWS） 已降级');
    expect(text).toContain('应用自带的唤醒词模型没能放进数据目录（缺 kws/tokens.txt）');
    expect(text).toContain('重启 CPM-o Desktop 会自动补齐');
    expect(html).not.toContain(DOWNLOAD_MODELS_COMMAND);
  });

  it('服务端没有 pet.wakeToTalk（旧版）：不出「喊名字开始对话」区块；没有唤醒词时如实说', () => {
    const html = render({ wake: null, keywords: [] });
    expect(html).not.toContain('cpm-wake-to-talk');
    expect(textOf(html)).toContain('还没有唤醒词');
  });

  it('文案全部来自文案包：英文包同样给出各状态句', () => {
    const en = getMessages('en').automation.perception;
    expect(en.state.ready).toBe('Ready');
    expect(en.wake.listening(en.either(['“小助手”']))).toBe('The pet is listening: say “小助手” to start a conversation.');
    expect(en.either(['a', 'b', 'c'])).toBe('a, b or c');
  });
});
