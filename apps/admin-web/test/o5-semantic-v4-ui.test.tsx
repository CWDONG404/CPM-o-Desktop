/**
 * MiniCPM-o 5.5 Realtime API v4（semantic-v4）的前端落点：
 * - 设置紧凑行（CompactNamespaceRows）：配置面现值协议为 semantic-v4 时，System 参考音频 / TTS Prompt 音频输入框带
 *   「本机 WAV 绝对路径，或 builtin:ref_minicpm_signature_fix.wav」占位；v3 / realtime-plain 下照旧不出；
 * - 解释面板正文 fieldHelpText 的首行（lead）与 ConfigForm 的 fieldExtraOf：首行在上、注册表说明在下；
 * - 引导「语音模型」步（ConfigForm 子集 backendWsUrl / backendToken / dialect / ttsPromptAudioPath）：草稿协议 v4 时占位 + 说明首行，v3 不出；
 * - 部署自报来源的附加信息（DeploymentInfo）：v4 部署没有 recipe / fc_board，改给 /v1/info 原样 JSON；
 * - 文案：六语文字输入不可用提示按协议说（v3 / realtime-plain 没有文字通道、v4 要开工具调用），不再写死「semantic-v3 无 standalone 帧」；
 *   引导语音模型说明点到 v4 的本机音频；配置覆盖层 decodingPolicy 五语有标签、en 说明写清只对 v4 生效。
 * 本仓库前端测试不带 DOM 环境：静态渲染（renderToStaticMarkup）+ QueryClientProvider（配置面预先 setQueryData 进缓存）。
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it } from 'vitest';
import { ConfigForm, fieldExtraOf } from '../src/components/ConfigForm';
import { DeploymentInfo } from '../src/components/o5-recipe/DeploymentInfo';
import { fieldHelpText } from '../src/components/settings/compact/CompactFieldRow';
import { CompactNamespaceRows } from '../src/components/settings/compact/CompactNamespaceRows';
import { toCompactRow } from '../src/components/settings/compact/compactModel';
import { BUILTIN_REF_AUDIO } from '../src/components/settings/models/voiceProviders';
import { ONBOARDING_STEPS } from '../src/components/onboarding/steps';
import { en as enOverlay } from '../src/i18n/config/en';
import { fr as frOverlay } from '../src/i18n/config/fr';
import { ja as jaOverlay } from '../src/i18n/config/ja';
import { ko as koOverlay } from '../src/i18n/config/ko';
import { ru as ruOverlay } from '../src/i18n/config/ru';
import { LOCALES, useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor, O5RecipeDeploymentInfo } from '../src/types/api';
import { seedStore } from './helpers/ssrStore';

const CJK = /[぀-ヿ一-鿿]/;
const zh = getMessages('zh-CN');
const PLACEHOLDER = zh.settings.configForm.o5LocalAudio.placeholder(BUILTIN_REF_AUDIO);
const LEAD = zh.settings.configForm.o5LocalAudio.help(BUILTIN_REF_AUDIO);

function field(key: string, value: unknown, extra: Partial<ConfigFieldDescriptor> = {}, hint: Partial<ConfigFieldDescriptor['uiHint']> = {}): ConfigFieldDescriptor {
  return { key, kind: 'string', defaultValue: value, value, uiHint: { label: key, tier: 'advanced', ...hint }, ...extra };
}

/** o5-adapter 配置面：协议 + 两个音频键 + 一个不相干的字符串键（不该带占位）。 */
function o5(dialect: string, audio = ''): ConfigNamespaceDescriptor {
  return {
    namespace: 'o5-adapter',
    label: '前台语音模型',
    version: 1,
    fields: [
      field('backendWsUrl', 'wss://203.0.113.10:7029/e/demo-128k-300step/v1/realtime?mode=audio', {}, { tier: 'common', label: '模型端点' }),
      field('dialect', dialect, { kind: 'enum', enumOptions: ['semantic-v3', 'semantic-v4', 'realtime-plain', 'gpt-live'] }, { tier: 'common', label: '后端协议' }),
      field('systemRefAudioPath', audio, {}, { label: 'System 参考音频', help: '参考音频说明' }),
      field('ttsPromptAudioPath', audio, {}, { label: 'TTS Prompt 音频', help: 'TTS 说明' }),
      field('checkpointProfileId', '', {}, { label: 'Checkpoint Profile ID' }),
    ],
  };
}

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

/** 用给定的 o5-adapter 配置面渲染紧凑行（整面 tier=all）。 */
function renderRows(descriptor: ConfigNamespaceDescriptor): string {
  client.setQueryData(['config', 'o5-adapter'], descriptor);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <CompactNamespaceRows namespace="o5-adapter" tier="all" />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** 某一行的 HTML 片段（data-key 所在行的根元素起，到下一行根元素止）。 */
function rowOf(html: string, key: string): string {
  const at = html.indexOf(`data-key="${key}"`);
  expect(at, key).toBeGreaterThan(-1);
  const start = html.lastIndexOf('<div class="cpm-row', at);
  const rest = html.slice(start);
  const next = /<div class="cpm-row[" ]/.exec(rest.slice(1));
  return next === null ? rest : rest.slice(0, next.index + 1);
}

/** ConfigForm 里某字段的定位容器片段（data-config-field 起，到下一个字段容器止）。 */
function formFieldOf(html: string, key: string): string {
  const at = html.indexOf(`data-config-field="${key}"`);
  expect(at, key).toBeGreaterThan(-1);
  const rest = html.slice(at);
  const next = rest.indexOf('data-config-field="', 1);
  return next === -1 ? rest : rest.slice(0, next);
}

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});

describe('设置紧凑行：v4 音频键的本机文件占位', () => {
  it('semantic-v4：两个音频键的输入框带「本机 WAV 绝对路径，或 builtin:…」占位；其它字符串键不带', () => {
    const html = renderRows(o5('semantic-v4'));
    expect(PLACEHOLDER).toContain(BUILTIN_REF_AUDIO);
    expect(rowOf(html, 'systemRefAudioPath')).toContain(`placeholder="${PLACEHOLDER}"`);
    expect(rowOf(html, 'ttsPromptAudioPath')).toContain(`placeholder="${PLACEHOLDER}"`);
    expect(rowOf(html, 'checkpointProfileId')).not.toContain('placeholder=');
    expect(rowOf(html, 'backendWsUrl')).not.toContain('placeholder=');
    // 说明首行只进解释面板，不在行内
    expect(html).not.toContain(LEAD);
  });
  it('已填 builtin: 引用时照常显示值（占位只在空时可见）', () => {
    const html = renderRows(o5('semantic-v4', BUILTIN_REF_AUDIO));
    expect(rowOf(html, 'ttsPromptAudioPath')).toContain(`value="${BUILTIN_REF_AUDIO}"`);
  });
  for (const dialect of ['semantic-v3', 'realtime-plain', '']) {
    it(`协议「${dialect || '空'}」：音频键不出占位（v3 行为不变）`, () => {
      const html = renderRows(o5(dialect));
      expect(rowOf(html, 'systemRefAudioPath')).not.toContain('placeholder=');
      expect(rowOf(html, 'ttsPromptAudioPath')).not.toContain('placeholder=');
    });
  }
  it('en：占位换成英文、仍带 builtin 文件名', () => {
    seedStore(useLocaleStore, { preference: 'en', locale: 'en' });
    const html = renderRows(o5('semantic-v4'));
    const placeholder = getMessages('en').settings.configForm.o5LocalAudio.placeholder(BUILTIN_REF_AUDIO);
    expect(placeholder).toContain(BUILTIN_REF_AUDIO);
    expect(rowOf(html, 'ttsPromptAudioPath')).toContain(`placeholder="${placeholder}"`);
  });
});

describe('说明首行（解释面板 / ConfigForm extra）', () => {
  const row = toCompactRow(field('ttsPromptAudioPath', '', {}, { help: 'TTS 说明' }));
  const line = (reason: string): string => `锁定原因：${reason}`;
  it('fieldHelpText：lead 在最前、注册表说明在后；lead 缺省 / 空串与原来一致', () => {
    expect(fieldHelpText(row, line, LEAD)).toBe(`${LEAD}\nTTS 说明`);
    expect(fieldHelpText(row, line)).toBe('TTS 说明');
    expect(fieldHelpText(row, line, '')).toBe('TTS 说明');
    expect(fieldHelpText(toCompactRow(field('x', '')), line, LEAD)).toBe(LEAD);
  });
  it('fieldExtraOf：没有 lead 时就是注册表说明本身；有 lead 时两行（lead 在上）', () => {
    expect(fieldExtraOf('TTS 说明', undefined)).toBe('TTS 说明');
    expect(fieldExtraOf(undefined, '')).toBeUndefined();
    const twoLines = renderToStaticMarkup(<>{fieldExtraOf('TTS 说明', LEAD)}</>);
    expect(twoLines).toBe(`<div>${LEAD}</div><div>TTS 说明</div>`);
    expect(renderToStaticMarkup(<>{fieldExtraOf(undefined, LEAD)}</>)).toBe(`<div>${LEAD}</div>`);
  });
});

describe('引导「语音模型」步（ConfigForm 子集）', () => {
  const only = ONBOARDING_STEPS.find((step) => step.key === 'voice')?.only;
  const render = (dialect: string): string => renderToStaticMarkup(<ConfigForm descriptor={o5(dialect)} saving={false} onSave={() => undefined} only={only} />);
  it('步骤字段含协议与 TTS Prompt 音频（同一表单，占位跟草稿协议走）', () => {
    expect(only).toEqual(['backendWsUrl', 'backendToken', 'dialect', 'ttsPromptAudioPath']);
  });
  it('草稿协议 semantic-v4：TTS Prompt 输入框占位 + 说明首行在注册表说明之上', () => {
    const tts = formFieldOf(render('semantic-v4'), 'ttsPromptAudioPath');
    expect(tts).toContain(`placeholder="${PLACEHOLDER}"`);
    expect(tts).toContain(LEAD);
    expect(tts.indexOf(LEAD)).toBeLessThan(tts.indexOf('TTS 说明'));
  });
  it('草稿协议 semantic-v3：没有占位、只有注册表说明', () => {
    const tts = formFieldOf(render('semantic-v3'), 'ttsPromptAudioPath');
    expect(tts).not.toContain('placeholder=');
    expect(tts).not.toContain(LEAD);
    expect(tts).toContain('TTS 说明');
  });
});

describe('部署自报信息：v4 /v1/info', () => {
  const v4Info = {
    infoUrl: 'https://203.0.113.10:7029/e/demo-128k-300step/v1/info',
    endpoint: 'demo-128k-300step',
    protocolVersion: '4',
    realtimePath: '/e/demo-128k-300step/v1/realtime?mode=audio',
    profileId: '0930-mergeall-iter300',
    modelFamily: 'o5',
    deploymentMode: 'tp2',
    sdkVersion: '0.4.0',
    ptPath: '/models/demo.pt',
    sessionDefaults: { nonSpokenScheduling: 'latency' },
    workers: { available: 7, total: 8, queueLength: 0 },
    raw: { protocol_version: '4', models: [{ model: { profile_id: '0930-mergeall-iter300' } }] },
  };
  it('只有 v4Info（没有 recipe / fc_board）也渲染折叠面板（以前整块返回 null，/v1/info 原样 JSON 看不到）', () => {
    const info: O5RecipeDeploymentInfo = { baseUrl: 'https://203.0.113.10:7029/e/demo-128k-300step', detail: 'v4 部署自报（GET …/v1/info）', v4Info };
    const html = renderToStaticMarkup(<DeploymentInfo info={info} />);
    expect(html).toContain(zh.settings.o5Recipe.deployment.title);
    // 折叠面板默认收起：标题在、正文（说明行 + JSON）由 antd 懒渲染，这里只验不再整块返回 null
    expect(html).not.toBe('');
  });
  it('既没有 recipe / fc_board 也没有 v4Info：不渲染', () => {
    expect(renderToStaticMarkup(<DeploymentInfo info={{ baseUrl: 'https://h', detail: 'x' }} />)).toBe('');
  });
});

describe('文案：按协议说', () => {
  for (const locale of LOCALES) {
    it(`${locale}：文字输入不可用提示点到 v3 / realtime-plain / v4，不再写死「semantic-v3 无 standalone 帧」`, () => {
      const m = getMessages(locale);
      const text = m.chat.voiceBar.textUnsupported;
      for (const dialect of ['semantic-v3', 'realtime-plain', 'semantic-v4']) expect(text, `${locale}.${dialect}`).toContain(dialect);
      expect(text).not.toContain('standalone');
      // v4 要开的那个开关就是开始页「工具调用」胶囊的名字
      expect(text).toContain(m.start.channels.toolCalls);
      // 引导语音模型说明面向普通用户：不讲协议 / init 细节（v3 服务器路径、v4 本机 WAV 或 builtin: 的区别写在
      // 同一步「TTS Prompt 音频」字段的说明里，见下方配置覆盖层用例），只点到参考音频与「拉取原生配方」按钮
      const intro = m.onboarding.steps.voice.intro;
      expect(intro, locale).not.toMatch(/semantic-v\d|realtime-plain|\binit\b|builtin:/);
      expect(intro, locale).toContain('TTS');
      expect(intro, locale).toContain(m.settings.o5Recipe.button);
      expect(m.settings.o5Recipe.deployment.v4Info).toContain('/v1/info');
      if (locale === 'en' || locale === 'fr' || locale === 'ru') expect(CJK.test(text), locale).toBe(false);
    });
  }
  // 解码策略的标签 2026-12-21 去掉了「v4」前缀：这个键 v4 与 v5 都发（isBase64SemanticDialect），只标 v4 是假话。
  it('配置覆盖层：decodingPolicy 五语都有标签，en 说明给两个取值并写清 v4 / v5 都发；音频键 en 说明分 v3 / v4 两种含义', () => {
    for (const [name, overlay] of Object.entries({ en: enOverlay, fr: frOverlay, ru: ruOverlay, ja: jaOverlay, ko: koOverlay })) {
      const label = overlay.fields['o5-adapter.decodingPolicy']?.label ?? '';
      expect(label.trim(), name).not.toBe('');
      expect(label, name).not.toContain('v4');
    }
    const help = enOverlay.fields['o5-adapter.decodingPolicy']?.help ?? '';
    for (const word of ['semantic-v4', 'semantic-v5', 'constrained_decoding', 'raise_protocol_error', 'config.decoding_policy']) expect(help).toContain(word);
    for (const key of ['systemRefAudioPath', 'ttsPromptAudioPath']) {
      const text = enOverlay.fields[`o5-adapter.${key}`]?.help ?? '';
      expect(text, key).toContain('semantic-v3');
      expect(text, key).toContain('semantic-v4');
      expect(text, key).toContain(BUILTIN_REF_AUDIO);
    }
    expect(enOverlay.fields['o5-adapter.dialect']?.help).toContain('semantic-v4');
    expect(enOverlay.fields['o5-adapter.dialect']?.help).toContain('/e/<endpoint>/v1/realtime');
    expect(enOverlay.fields['o5-adapter.queueGate']?.help).toContain('semantic-v4');
    expect(enOverlay.fields['o5-adapter.unitPolicy']?.help).toContain('semantic-v4');
  });
});
