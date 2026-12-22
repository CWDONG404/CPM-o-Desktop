/**
 * 设置 › 模型与端点 › 音色 区块（voiceLibraryModel 纯函数 + VoiceLibraryView 静态渲染）：
 * - 分段：跟随模型设置 →「预置音色」7 张（名字按 preset.key 本地化、默认那张带「默认」小标签、性别 · 语种、来源与许可 / 外链）→
 *   「我的音色」（来源标签 · 时长；空时一行引导）；不再有单独的「默认音色」卡；使用中标记；
 * - 预置卡没有改名 / 删除按钮；我的音色可改名，使用中不能删（按钮禁用 + 原因），其余可删（Popconfirm）；
 * - 不可用协议（GPT-Live / v3）：提示 + 选用禁用，库照常管理（导入 / 录一段 / 试听都在）；配置文件锁定、老核心同理；
 * - 会话进行中且选中的 ≠ 本场会话用的：区块里一条「这场会话用的是 X…」；
 * - 列表加载中 / 失败；「模型与端点」里不再有音色区块（10-18 挪到「音色」分组）；hideTitle 只留按钮；
 * - 导入 / 录制：超上传上限就地拒绝、原字节交服务端预检、服务端原因原样展示、麦克风失败如实说、剪过静音才注明。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

// 本仓前端测试没有 DOM：ModelListPane 链上的 store 载入时就碰 window——先摆一个最小的 window
vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    setTimeout: (): number => 0,
    clearTimeout: noop,
    location: { protocol: 'http:', host: 'test.local', search: '' },
  };
});

import { VoiceLibraryView } from '../src/components/settings/models/voices/VoiceLibraryView';
import { presetCredit, presetLanguageText, voiceSectionModel, type VoiceSectionInput } from '../src/components/settings/models/voices/voiceLibraryModel';
import { ModelListPaneView } from '../src/components/settings/models/ModelListPane';
import { mediaErrorText, runVoiceCheck, tooLargeText } from '../src/components/settings/models/voices/voiceDraft';
import { VoiceDraftPanel } from '../src/components/settings/models/voices/VoiceDraftPanel';
import { ApiError } from '../src/api/http';
import { VoiceMediaError } from '../src/utils/voiceMedia';
import { getMessages } from '../src/i18n/messages';
import { VOICE_DEFAULT_ID, VOICE_UPLOAD_MAX_BYTES } from '../src/utils/voiceLibrary';
import { PRESET_VOICES, userVoice } from './helpers/voiceFixtures';

const zh = getMessages('zh-CN');
const en = getMessages('en');
const noop = (): void => undefined;

const MINE = userVoice({ id: 'v_0123456789abcdef', name: '小王', source: 'record', durationSec: 7.4 });
const IMPORTED = userVoice({ id: 'v_fedcba9876543210', name: '播客片段', source: 'import', durationSec: 9 });
const BRIGHT = PRESET_VOICES[1]!;
const EN_MALE = PRESET_VOICES[6]!;

const BASE: VoiceSectionInput = { voices: [...PRESET_VOICES, MINE, IMPORTED], setting: { value: MINE.id, locked: false, missing: false }, unavailable: undefined, dialect: 'semantic-v4', sessionVoice: undefined };

function render(input: Partial<VoiceSectionInput> = {}, extra: { loading?: boolean; loadError?: string; playingKey?: string; locale?: 'zh-CN' | 'en' } = {}): string {
  const m = extra.locale === 'en' ? en : zh;
  const model = voiceSectionModel({ ...BASE, ...input }, m.voices);
  return renderToStaticMarkup(
    <VoiceLibraryView
      model={model}
      words={m.voices}
      common={m.common}
      {...(extra.loading !== undefined ? { loading: extra.loading } : {})}
      {...(extra.loadError !== undefined ? { loadError: extra.loadError } : {})}
      playingKey={extra.playingKey ?? null}
      onImport={noop}
      onRecord={noop}
      onPreview={noop}
      onSelect={noop}
      onRename={noop}
      onDelete={noop}
    />,
  );
}

/** 某张卡的 HTML（到下一张卡为止）。 */
function cardHtml(html: string, key: string): string {
  const start = html.indexOf(`data-voice="${key}"`);
  expect(start, key).toBeGreaterThan(-1);
  const next = html.indexOf('class="cpm-voice-card"', start);
  return html.slice(start, next < 0 ? undefined : next);
}
/** 卡里某个按钮的开标签。 */
function buttonTag(card: string, action: string): string | undefined {
  return card.match(new RegExp(`<button[^>]*data-action="${action}"[^>]*>`))?.[0];
}
const textOf = (html: string): string => html.replace(/<[^>]+>/g, '');

describe('卡片', () => {
  it('semantic-v5 只显示中文 / 英文语言入口，并隐藏跟随、导入和录音', () => {
    const model = voiceSectionModel({ ...BASE, dialect: 'semantic-v5', refAudioLang: 'zh', setting: { value: '', locked: false, missing: false } }, zh.voices);
    const html = renderToStaticMarkup(
      <VoiceLibraryView
        model={model}
        words={zh.voices}
        common={zh.common}
        showAudioActions={false}
        onImport={noop}
        onRecord={noop}
        onPreview={noop}
        onSelect={noop}
        onRename={noop}
        onDelete={noop}
      />,
    );
    expect(model.showFollow).toBe(false);
    expect(model.presets).toHaveLength(2);
    expect(model.presets.map((card) => card.name)).toEqual(['中文', '英文']);
    expect(model.mine).toEqual([]);
    expect(html).not.toContain('data-voice="follow"');
    expect(html).not.toContain('data-action="import-voice"');
    expect(html).not.toContain('data-action="record-voice"');
    expect(html).not.toContain('data-group="mine"');
    expect(textOf(html)).not.toContain('来源');
    expect(textOf(html)).toContain('中文');
    expect(textOf(html)).toContain('英文');
  });

  it('分段与顺序：跟随模型设置 → 预置 7 张（服务端顺序）→ 我的音色；不再有单独的默认音色卡', () => {
    const html = render();
    const keys = [...html.matchAll(/data-voice="([^"]+)"/g)].map((match) => match[1]);
    expect(keys).toEqual(['follow', ...PRESET_VOICES.map((item) => item.id), MINE.id, IMPORTED.id]);
    expect(html.indexOf('data-group="presets"')).toBeLessThan(html.indexOf('data-group="mine"'));
    expect(textOf(html)).toContain('预置音色');
    expect(textOf(html)).toContain('我的音色');
    expect([...html.matchAll(/data-kind="preset"/g)]).toHaveLength(7);
    expect(cardHtml(html, MINE.id)).toContain('data-in-use="true"');
    expect(cardHtml(html, 'follow')).toContain('data-in-use="false"');
    expect(textOf(cardHtml(html, MINE.id))).toContain('录制 · 7.4 秒');
    expect(textOf(cardHtml(html, IMPORTED.id))).toContain('导入 · 9.0 秒');
    expect(textOf(cardHtml(html, 'follow'))).toContain('用模型条目自己的参考音频（原来的做法）');
    // 界面上不出现技术词
    expect(textOf(html)).not.toMatch(/sha|base64|WAV/i);
  });

  it('预置卡：本地化名字、默认那张带「默认」小标签、性别 · 语种、来源与许可（有链接是外链），可试听可选用、没有改名 / 删除', () => {
    const html = render();
    const def = cardHtml(html, VOICE_DEFAULT_ID);
    expect(textOf(def)).toContain('默认 · 温柔女声');
    expect(def).toContain('cpm-voice-default-tag');
    expect(textOf(def)).toContain('女声 · 中文');
    // 项目自有、没有许可：只写来源
    expect(textOf(def)).toContain('来源：MiniCPM-o 5.5 training reference audio');
    const bright = cardHtml(html, BRIGHT.id);
    expect(textOf(bright)).toContain('清亮女声');
    expect(bright).not.toContain('cpm-voice-default-tag');
    expect(textOf(bright)).toContain('来源：AISHELL-3 (OpenSLR 93), speaker SSB0057 · Apache-2.0');
    expect(bright).toMatch(/<a [^>]*href="https:\/\/www.openslr.org\/93\/"/);
    const male = cardHtml(html, EN_MALE.id);
    expect(textOf(male)).toContain('英式男声');
    expect(textOf(male)).toContain('男声 · 英文');
    expect(textOf(male)).toContain('· CC0-1.0');
    expect(male).not.toContain('<a ');
    for (const item of PRESET_VOICES) {
      const card = cardHtml(html, item.id);
      expect(buttonTag(card, 'preview'), item.id).toBeDefined();
      expect(buttonTag(card, 'select'), item.id).not.toContain('disabled');
      expect(buttonTag(card, 'rename'), item.id).toBeUndefined();
      expect(buttonTag(card, 'delete'), item.id).toBeUndefined();
    }
    // 服务端中文名不直接显示（英文界面）
    const english = render({}, { locale: 'en' });
    expect(textOf(cardHtml(english, VOICE_DEFAULT_ID))).toContain('Default · Gentle female');
    expect(textOf(cardHtml(english, VOICE_DEFAULT_ID))).toContain('Female · Chinese');
    expect(textOf(cardHtml(english, EN_MALE.id))).toContain('British male');
    expect(textOf(cardHtml(english, EN_MALE.id))).toContain('Male · English');
    expect(textOf(cardHtml(english, BRIGHT.id))).toContain('Source: AISHELL-3');
    expect(english).not.toMatch(/温柔女声|清亮女声|英式男声/);
  });

  it('来源与许可的写法（纯函数）：license 空只写来源；来源也空 = 随应用附带；只认 http(s) 链接', () => {
    const t = zh.voices;
    expect(presetCredit({ source: 'X', license: 'Apache-2.0', sourceUrl: 'https://a.b/' }, t)).toEqual({ text: '来源：X · Apache-2.0', url: 'https://a.b/' });
    expect(presetCredit({ source: 'X', license: '' }, t)).toEqual({ text: '来源：X' });
    expect(presetCredit({ source: '', license: '' }, t)).toEqual({ text: '随应用附带' });
    expect(presetCredit({ source: 'X', license: '', sourceUrl: 'javascript:alert(1)' }, t)).toEqual({ text: '来源：X' });
    expect(presetLanguageText('zh-CN', t)).toBe('中文');
    expect(presetLanguageText('en-GB', t)).toBe('英文');
    expect(presetLanguageText('ja-JP', t)).toBe('ja-JP');
  });

  it('跟随模型设置那张：没有试听 / 改名 / 删除；使用中的显示「使用中」', () => {
    const follow = cardHtml(render({ setting: { value: '', locked: false, missing: false } }), 'follow');
    expect(buttonTag(follow, 'preview')).toBeUndefined();
    expect(buttonTag(follow, 'rename')).toBeUndefined();
    expect(buttonTag(follow, 'delete')).toBeUndefined();
    expect(buttonTag(follow, 'select')).toContain('data-state="in-use"');
    expect(textOf(follow)).toContain('使用中');
  });

  it('我的音色：可改名；使用中的不能删（原因进模型），其余可删', () => {
    const html = render();
    const inUse = cardHtml(html, MINE.id);
    expect(buttonTag(inUse, 'delete')).toContain('disabled');
    expect(buttonTag(inUse, 'rename')).not.toContain('disabled');
    const other = cardHtml(html, IMPORTED.id);
    expect(buttonTag(other, 'delete')).not.toContain('disabled');
    expect(buttonTag(other, 'select')).not.toContain('disabled');
    const model = voiceSectionModel(BASE, zh.voices);
    expect(model.mine.find((card) => card.id === MINE.id)?.deleteBlocked).toBe('正在使用，先换别的音色再删');
    expect(model.presets.every((card) => !card.manageable)).toBe(true);
  });

  it('我的音色为空：一行引导', () => {
    const html = render({ voices: PRESET_VOICES, setting: { value: VOICE_DEFAULT_ID, locked: false, missing: false } });
    expect(html).toContain('cpm-voice-mine-empty');
    expect(textOf(html)).toContain(zh.voices.section.mineEmpty);
    expect(cardHtml(html, VOICE_DEFAULT_ID)).toContain('data-in-use="true"');
  });

  it('试听中的卡显示「停止」', () => {
    expect(textOf(cardHtml(render({}, { playingKey: IMPORTED.id }), IMPORTED.id))).toContain('停止');
  });
});

describe('不可用 / 锁定 / 会话中', () => {
  it('GPT-Live：提示说明原因，选用全部禁用，库照常管理', () => {
    const html = render({ unavailable: 'gpt-live', dialect: 'gpt-live' });
    expect(html).toContain('data-notice="unavailable"');
    expect(textOf(html)).toContain('GPT-Live 用自己的音色名，在模型条目里设置。');
    expect(textOf(html)).toContain(zh.voices.section.unavailableManage);
    for (const key of [VOICE_DEFAULT_ID, BRIGHT.id, IMPORTED.id]) expect(buttonTag(cardHtml(html, key), 'select')).toContain('disabled');
    expect(html).toContain('data-action="import-voice"');
    expect(html).toContain('data-action="record-voice"');
    expect(buttonTag(cardHtml(html, IMPORTED.id), 'delete')).not.toContain('disabled');
    expect(voiceSectionModel({ ...BASE, unavailable: 'gpt-live', dialect: 'gpt-live' }, zh.voices).selectBlocked).toBe(zh.voices.unavailable.gptLive);
  });

  it('semantic-v3 / realtime-plain 各一句', () => {
    expect(textOf(render({ unavailable: 'semantic-v3', dialect: 'semantic-v3' }))).toContain(zh.voices.unavailable.semanticV3);
    expect(textOf(render({ unavailable: 'realtime-plain', dialect: 'realtime-plain' }))).toContain(zh.voices.unavailable.realtimePlain);
  });

  it('协议还没读到：不出提示，但选用先禁用', () => {
    const html = render({ unavailable: 'loading', dialect: '' });
    expect(html).not.toContain('data-notice=');
    expect(buttonTag(cardHtml(html, IMPORTED.id), 'select')).toContain('disabled');
  });

  it('配置文件锁定：说明 + 选用禁用', () => {
    const html = render({ setting: { value: MINE.id, locked: true, missing: false, file: '/Users/x/.cpm-harness/config.json' } });
    expect(html).toContain('data-notice="locked"');
    expect(textOf(html)).toContain('音色由配置文件 /Users/x/.cpm-harness/config.json 指定');
    expect(buttonTag(cardHtml(html, IMPORTED.id), 'select')).toContain('disabled');
  });

  it('老核心没有这个键：提示升级，选用禁用', () => {
    const html = render({ setting: { value: undefined, locked: false, missing: true } });
    expect(html).toContain('data-notice="core"');
    expect(buttonTag(cardHtml(html, IMPORTED.id), 'select')).toContain('disabled');
  });

  it('会话进行中且选中的 ≠ 本场会话用的：一条提示；相同则不出', () => {
    const html = render({ sessionVoice: { id: VOICE_DEFAULT_ID, name: '默认 · 温柔女声', builtin: true } });
    expect(html).toContain('cpm-voice-session-hint');
    expect(textOf(html)).toContain('这场会话用的是「默认 · 温柔女声」，新选的音色从下一场会话开始生效');
    expect(textOf(render({ sessionVoice: { id: EN_MALE.id, name: '英式男声', builtin: true } }, { locale: 'en' }))).toContain('This session is using &quot;British male&quot;');
    expect(render({ sessionVoice: { id: MINE.id, name: '小王' } })).not.toContain('cpm-voice-session-hint');
    // 本场会话跟随模型设置
    expect(textOf(render({ sessionVoice: { id: '' } }))).toContain('这场会话用的是「跟随模型设置」');
  });
});

describe('加载态与插槽', () => {
  it('列表加载中：只有跟随模型设置一张 + 转圈（不出两段小标题）；失败：错误提示', () => {
    const loading = render({ voices: undefined }, { loading: true });
    expect([...loading.matchAll(/data-voice="/g)].length).toBe(1);
    expect(loading).toContain('ant-spin');
    expect(loading).not.toContain('data-group=');
    expect(textOf(render({ voices: undefined }, { loadError: 'HTTP 500' }))).toContain('音色库加载失败：HTTP 500');
  });

  it('区块带 voices 锚点', () => {
    expect(render()).toContain('data-anchor="voices"');
  });

  it('模型与端点里不再有音色区块（10-18 挪到「音色」分组）', () => {
    const html = renderToStaticMarkup(<ModelListPaneView more={<i data-slot="more" />} recipeAction={null} onAdd={noop} onEdit={noop} onUse={noop} onEditRuntime={noop} />);
    expect(html).toContain('data-slot="more"');
    expect(html).not.toContain('cpm-voice-library');
    expect(html).not.toContain('data-anchor="voices"');
  });

  it('hideTitle：不出区块标题，按钮照常', () => {
    const model = voiceSectionModel(BASE, zh.voices);
    const html = renderToStaticMarkup(<VoiceLibraryView model={model} hideTitle words={zh.voices} common={zh.common} onImport={noop} onRecord={noop} onPreview={noop} onSelect={noop} onRename={noop} onDelete={noop} />);
    expect(html).not.toContain('cpm-model-section-title');
    expect(html).toContain('data-action="import-voice"');
    expect(html).toContain('data-action="record-voice"');
    expect(render()).toContain('cpm-model-section-title');
  });
});

describe('导入 / 录制：服务端预检与失败原因', () => {
  const t = zh.voices;
  const ok = { durationSec: 7.4, voicedSec: 6.8, trimmedSec: 1.2, sourceFormat: 'm4a' };
  it('超过上传上限就地拒绝，不调服务端', async () => {
    let called = 0;
    const outcome = await runVoiceCheck(new Uint8Array(VOICE_UPLOAD_MAX_BYTES + 1), 'big.wav', t, async () => {
      called += 1;
      return ok;
    });
    expect(outcome).toEqual({ ok: false, text: '这个文件有 12 MB，超过 12 MB：请截一段 6–10 秒的人声再导入' });
    expect(tooLargeText(15.34 * 1024 * 1024, t)).toBe('这个文件有 15.3 MB，超过 12 MB：请截一段 6–10 秒的人声再导入');
    expect(called).toBe(0);
  });
  it('原字节转 base64 + 文件名交服务端；合格回预检结果与同一份字节', async () => {
    const seen: unknown[] = [];
    const outcome = await runVoiceCheck(new Uint8Array([1, 2, 3]), '采访.m4a', t, async (request) => {
      seen.push(request);
      return ok;
    });
    expect(seen).toEqual([{ audio: 'AQID', filename: '采访.m4a' }]);
    expect(outcome).toEqual({ ok: true, check: ok, audio: 'AQID' });
  });
  it('服务端不合格（400）：原话展示；网络等失败包一句', async () => {
    const reason = '这段音频几乎没有声音（有声部分只有 0.3 秒）：检查麦克风，或换一段有清楚人声的音频';
    expect(await runVoiceCheck(new Uint8Array([1]), 'a.wav', t, async () => Promise.reject(new ApiError(reason, 400, '/voices/check')))).toEqual({ ok: false, text: reason });
    expect(await runVoiceCheck(new Uint8Array([1]), 'a.wav', t, async () => Promise.reject(new TypeError('Failed to fetch')))).toEqual({ ok: false, text: '没能处理这段音频：Failed to fetch' });
  });
  it('麦克风 / 采集失败：如实说明', () => {
    expect(mediaErrorText(new VoiceMediaError('mic-denied', 'NotAllowedError'), t)).toBe(t.recordModal.micDenied);
    expect(mediaErrorText(new VoiceMediaError('mic-missing', 'NotFoundError'), t)).toBe(t.recordModal.micMissing);
    expect(mediaErrorText(new VoiceMediaError('mic-failed', 'busy'), t)).toBe('打不开麦克风：busy');
    expect(mediaErrorText(new VoiceMediaError('unsupported', 'x'), t)).toBe(t.recordModal.unsupported);
    expect(mediaErrorText(new Error('x'), t)).toBe('打不开麦克风：x');
  });
  it('预检结果：剪过首尾静音才注明', () => {
    const render = (trimmedSec: number): string =>
      textOf(renderToStaticMarkup(<VoiceDraftPanel state={{ kind: 'ready', check: { ...ok, trimmedSec }, audio: 'AQID', filename: 'a.m4a', url: 'blob:x' }} words={t} name="小王" onName={noop} playing={false} onPreview={noop} />));
    expect(render(1.2)).toContain('7.4 秒（已去掉首尾静音）');
    expect(render(0)).toContain('7.4 秒');
    expect(render(0)).not.toContain('已去掉首尾静音');
    const problem = renderToStaticMarkup(<VoiceDraftPanel state={{ kind: 'problem', text: '服务端原话' }} words={t} name="" onName={noop} playing={false} onPreview={noop} />);
    expect(problem).toContain('data-state="problem"');
    expect(textOf(problem)).toContain('服务端原话');
  });
});
