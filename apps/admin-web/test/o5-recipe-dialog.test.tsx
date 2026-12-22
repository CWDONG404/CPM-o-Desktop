/**
 * 「拉取原生配方」弹窗：失败码 → 六语人话（哪个来源、哪一步、下一步）、内置来源名本地化、分组与默认勾选（路由器要主动勾）、
 * 写入计数、值的展示文本、字段名本地化；组件静态渲染（字段组的状态 / 锁定 / 拒绝原因、失败提示）。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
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

import type { O5RecipeFailure, O5RecipeFailureCode, O5RecipeFieldPreview, O5RecipePreview } from '../src/types/api';
import { LOCALES, useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { defaultGroups, failureView, fieldLabel, groupFields, sourceName, valueText, writeCount } from '../src/components/o5-recipe/recipeText';
import { RecipeFieldGroup } from '../src/components/o5-recipe/RecipeFieldGroup';
import { RecipeFailureAlert } from '../src/components/o5-recipe/RecipeFailureAlert';

const ALL_CODES: O5RecipeFailureCode[] = [
  'source-unknown', 'missing-url', 'missing-endpoint', 'invalid-config', 'unreachable', 'timeout', 'tls', 'auth', 'forbidden', 'not-open',
  'not-found', 'http-status', 'too-large', 'not-json', 'bad-response', 'empty', 'invalid-catalog', 'no-native-recipe', 'recipe-not-found',
  'changed', 'nothing-to-write', 'write-failed',
];
const HUB = 'hub.example.com';
// 适配器自带的来源类型（本机装了适配器时才有）：界面不认识它的类型名，文案一律走通用那一支。
const CONTEXT = { kind: 'extra-adapter', sourceName: '推荐配方', suggestedUrl: 'https://recipes.example.com/catalog.json' };

function failure(code: O5RecipeFailureCode, params: O5RecipeFailure['params'] = {}): O5RecipeFailure {
  return { code, step: 'connect', message: `服务端原文 ${code}`, nextStep: `服务端下一步 ${code}`, params };
}

function field(path: string, extra: Partial<O5RecipeFieldPreview>): O5RecipeFieldPreview {
  const dot = path.indexOf('.');
  return { path, namespace: path.slice(0, dot), key: path.slice(dot + 1), label: path, next: 'x', status: 'write', ...extra };
}

const recipe: O5RecipePreview = {
  id: 'demo-zh-voice-a',
  label: 'Voice A',
  default: true,
  fingerprint: 'f',
  fields: [
    field('o5-adapter.ttsPromptAudioPath', { group: 'o5', label: 'TTS Prompt 音频', current: '', next: '/a.wav' }),
    field('o5-adapter.unitPolicy', { group: 'o5', status: 'locked-file', sourceFile: '/u/config.json' }),
    field('interaction.taskPrompt', { group: 'prompts', status: 'same' }),
    field('brain-router.model', { group: 'router', next: 'router-9b' }),
    field('brain.endpoint', { status: 'rejected', rejectCode: 'out-of-scope' }),
  ],
};

/** 静态渲染读的是语言 store 的初始态（useSyncExternalStore 的服务端快照）：渲染断言按同一语言取文案。 */
const RENDER_LOCALE = useLocaleStore.getState().locale;

describe('失败文案（六语）', () => {
  it.each(LOCALES)('%s：每个失败码都有标题 / 说明 / 下一步，不回落服务端原文', (locale) => {
    const t = getMessages(locale).settings.o5Recipe;
    for (const code of ALL_CODES) {
      const view = failureView(failure(code, { host: HUB, status: 500 }), CONTEXT, t);
      expect(view.title.trim(), `${locale} ${code}`).not.toBe('');
      expect(view.message.trim(), `${locale} ${code}`).not.toBe('');
      expect(view.nextStep.trim(), `${locale} ${code}`).not.toBe('');
      expect(view.message).not.toContain('服务端原文');
      expect(view.nextStep).not.toContain('服务端下一步');
    }
  });

  it('连不上：标题点名来源与步骤，说明带主机，下一步提网络；适配器自带的来源类型走通用那一支（文案里不点名任何具体来源产品）', () => {
    const view = failureView(failure('unreachable', { host: HUB, detail: 'getaddrinfo ENOTFOUND' }), CONTEXT, getMessages('zh-CN').settings.o5Recipe);
    expect(view.title).toBe('「推荐配方」连接来源失败');
    expect(view.message).toBe('连不上 hub.example.com');
    expect(view.nextStep).toContain('VPN');
    expect(view.detail).toBe('getaddrinfo ENOTFOUND');
    // 部署自报仍有自己的一支（内置类型）
    expect(failureView(failure('unreachable', { host: HUB }), { ...CONTEXT, kind: 'deployment' }, getMessages('zh-CN').settings.o5Recipe).message).toBe('连不上部署（hub.example.com）');
  });

  it('目录没开放免密钥读取（not-open）：说明点名读取位置，下一步让找目录维护者或改选自定义 URL（不点名内部配置中心）', () => {
    const notOpen = { ...failure('not-open', { status: 403, target: 'team / prod / o5-recipes', detail: '命名空间 team/o5-recipes 未开放免密钥读取' }), step: 'read' as const };
    const zh = failureView(notOpen, CONTEXT, getMessages('zh-CN').settings.o5Recipe);
    expect(zh.title).toBe('「推荐配方」读取配方失败');
    expect(zh.message).toBe('这份配方目录（team / prod / o5-recipes）还没开放免密钥读取');
    expect(zh.nextStep).toMatch(/维护者[\s\S]*自定义 URL/);
    expect(zh.detail).toBe('命名空间 team/o5-recipes 未开放免密钥读取');
    const en = failureView(notOpen, { ...CONTEXT, sourceName: 'Recommended recipes' }, getMessages('en').settings.o5Recipe);
    expect(en.message).toContain('(team / prod / o5-recipes) is not open for reading without a key');
    expect(en.nextStep).toMatch(/maintains this catalog[\s\S]*"Custom URL \(JSON\)"/);
  });

  it('要登录 / 被拒（401 / 403）：下一步只讲换一个能读的目录地址，不提任何产品专属密钥', () => {
    const t = getMessages('zh-CN').settings.o5Recipe;
    expect(failureView(failure('auth', { status: 401 }), CONTEXT, t).nextStep).toBe('换一个不需要登录的目录地址');
    expect(failureView(failure('forbidden', { status: 403 }), CONTEXT, t).nextStep).toBe('换一个公开可读的目录地址');
    // 来源类型换成内置的 url：同一句（这两条本来就与来源类型无关）
    expect(failureView(failure('auth', { status: 401 }), { ...CONTEXT, kind: 'url' }, t).nextStep).toBe('换一个不需要登录的目录地址');
  });

  it('部署自报 agent_tools_v2 500：点名「随包内置示例配方」这条来源——它每个发行版都注册、永远可用，所以照着做一定有东西可选', () => {
    const t = getMessages('zh-CN').settings.o5Recipe;
    const view = failureView({ ...failure('no-native-recipe', { status: 500 }), step: 'read' }, { ...CONTEXT, kind: 'deployment', sourceName: '语音模型部署自报' }, t);
    expect(view.message).toBe('部署没有提供原生配方接口（agent_tools_v2 返回 HTTP 500）');
    expect(view.nextStep).toContain(t.builtinSources.builtin);
    const en = getMessages('en').settings.o5Recipe;
    const enView = failureView({ ...failure('no-native-recipe', { status: 500 }), step: 'read' }, { ...CONTEXT, kind: 'deployment' }, en);
    expect(enView.message).toContain('agent_tools_v2 returned HTTP 500');
    expect(enView.nextStep).toContain(en.builtinSources.builtin);
  });

  it.each(LOCALES)('%s：没有在线推荐目录（suggestedUrl 为空）时，missing-url 不留半句空括号，改指随包内置目录；填了地址才把它拼出来', (locale) => {
    const t = getMessages(locale).settings.o5Recipe;
    const empty = failureView(failure('missing-url'), { ...CONTEXT, kind: 'url', suggestedUrl: '' }, t).nextStep;
    // 这一条是红→绿的那一条：以前空地址被原样拼进去，只留一句「可用首页目录 ⟨空⟩」，没有任何可去之处
    expect(empty, locale).toContain(t.builtinSources.builtin);
    expect(empty, locale).not.toMatch(/https?:\/\//);
    // 空插值留下的痕迹：收尾前的空格（「…目录 ）」）或句中的连续空格（「…カタログ  が…」）
    expect(empty, locale).not.toMatch(/\s[）)]/);
    expect(empty, locale).not.toMatch(/\s{2,}/);
    // 发行方填了在线目录地址：照旧把它推荐出来
    const filled = failureView(failure('missing-url'), CONTEXT, t).nextStep;
    expect(filled, locale).toContain(CONTEXT.suggestedUrl);
  });

  it('部署自报证书没通过：下一步与 core 同一句（自签直说「这是自签证书」，内网 CA / 过期说「自签或内网 CA 证书」）；目录类来源照旧', () => {
    const t = getMessages('zh-CN').settings.o5Recipe;
    const deployment = { ...CONTEXT, kind: 'deployment' as const, sourceName: '语音模型部署自报' };
    const selfSigned = failureView(failure('tls', { host: '203.0.113.10:7029', detail: 'GET https://203.0.113.10:7029/e/x/v1/info：self-signed certificate' }), deployment, t);
    expect(selfSigned.nextStep).toBe(
      '这是自签证书：在「设置 › 模型与端点 › 前台语音模型」编辑这条端点，勾选「跳过 TLS 证书校验」后「保存并使用」，或打开分区「高级设置」里的同名开关；不想跳过校验就在启动时配 NODE_EXTRA_CA_CERTS=<CA 证书路径>；改好后重新拉取',
    );
    const internal = failureView(failure('tls', { host: 'h', detail: 'unable to verify the first certificate' }), deployment, t);
    expect(internal.nextStep.startsWith('自签或内网 CA 证书：在「设置 › 模型与端点 › 前台语音模型」')).toBe(true);
    // 没带原文（老服务端）也按「自签或内网 CA」说
    expect(failureView(failure('tls', { host: 'h' }), deployment, t).nextStep.startsWith('自签或内网 CA 证书：')).toBe(true);
    expect(failureView(failure('tls', { host: 'h', detail: 'SELF_SIGNED_CERT_IN_CHAIN' }), deployment, t).nextStep.startsWith('这是自签证书：')).toBe(true);
    expect(failureView(failure('tls', { host: 'h' }), { ...CONTEXT, kind: 'url' }, t).nextStep).toBe('检查电脑时间和公司根证书；内网自签证书可在启动时配 NODE_EXTRA_CA_CERTS');
    for (const locale of LOCALES) {
      const next = failureView(failure('tls', { host: 'h', detail: 'self-signed certificate' }), deployment, getMessages(locale).settings.o5Recipe).nextStep;
      expect(next, locale).toContain('NODE_EXTRA_CA_CERTS=<');
      expect(next, locale).toContain(getMessages(locale).settings.modelsPanel.editor.fields.tls);
    }
  });

  it('未知失败码回落服务端中文原文', () => {
    const view = failureView(failure('nope' as O5RecipeFailureCode), CONTEXT, getMessages('en').settings.o5Recipe);
    expect(view.message).toBe('服务端原文 nope');
    expect(view.nextStep).toBe('服务端下一步 nope');
  });
});

describe('来源名 / 字段名本地化', () => {
  it('内置来源（编号与默认中文名都没改）按语言显示；改过名字的照原样', () => {
    const en = getMessages('en').settings.o5Recipe;
    expect(sourceName({ id: 'custom-url', label: '自定义 URL（JSON）' }, en)).toBe('Custom URL (JSON)');
    expect(sourceName({ id: 'deployment', label: '语音模型部署自报' }, en)).toBe('Voice model deployment self-report');
    expect(sourceName({ id: 'builtin', label: '随包内置示例配方' }, en)).toBe('Bundled example recipes');
    expect(sourceName({ id: 'custom-url', label: '我的目录' }, en)).toBe('我的目录');
    // 适配器自带的来源（不在 builtinSources 里）：按配置里的名字原样显示
    expect(sourceName({ id: 'custom', label: 'Team catalog' }, en)).toBe('Team catalog');
  });

  it.each(LOCALES)('%s：随包内置来源的名字与类型标签六语都有，且与 zh-CN 的缺省名一一对上', (locale) => {
    const t = getMessages(locale).settings.o5Recipe;
    // 名字按来源编号查、类型标签按 core 的 type 串查（两者同名纯属巧合，含义不同）
    expect(t.builtinSources.builtin.trim(), locale).not.toBe('');
    expect(t.sourceTypes.builtin.trim(), locale).not.toBe('');
    expect(sourceName({ id: 'builtin', label: getMessages('zh-CN').settings.o5Recipe.builtinSources.builtin }, t), locale).toBe(t.builtinSources.builtin);
  });

  it('字段名：zh-CN 用服务端原文，其它语言走配置覆盖层（缺项回落 en → 原文）', () => {
    expect(fieldLabel({ path: 'o5-adapter.ttsPromptAudioPath', label: 'TTS Prompt 音频' }, 'zh-CN')).toBe('TTS Prompt 音频');
    expect(fieldLabel({ path: 'o5-adapter.ttsPromptAudioPath', label: 'TTS Prompt 音频' }, 'en')).toBe('TTS prompt audio');
    // 路由线合入后 brain-router.baseUrl 有了五语覆盖层：按语言显示
    expect(fieldLabel({ path: 'brain-router.baseUrl', label: 'brain-router.baseUrl' }, 'ja')).toBe('判定モデルのエンドポイント');
    // 当前版本还没有的键（更新版本的配方才有）：覆盖层缺项 → 回落原文
    expect(fieldLabel({ path: 'brain-router.futureKey', label: 'brain-router.futureKey' }, 'ja')).toBe('brain-router.futureKey');
  });
});

describe('分组与勾选', () => {
  it('按 MiniCPM-o 5.5 配方 → 提示词 → 路由器 → 不在可写范围 分组', () => {
    expect([...groupFields(recipe).keys()]).toEqual(['o5', 'prompts', 'router', 'other']);
  });

  it('默认勾选有要写字段的组，路由器除外；写入计数只算勾选组里的 write', () => {
    expect(defaultGroups(recipe)).toEqual(['o5']);
    expect(writeCount(recipe, ['o5'])).toBe(1);
    expect(writeCount(recipe, ['o5', 'router'])).toBe(2);
    expect(writeCount(recipe, ['prompts'])).toBe(0);
  });

  it('值的展示：空值 undefined；字符串原样；字符串数组逐段；对象 JSON', () => {
    expect(valueText('')).toBeUndefined();
    expect(valueText([])).toBeUndefined();
    expect(valueText({})).toBeUndefined();
    expect(valueText('a\nb')).toBe('a\nb');
    expect(valueText(['壳\n', '第二段'])).toBe('壳\n\n────\n第二段');
    expect(valueText({ unit_sec: 1 })).toBe('{\n  "unit_sec": 1\n}');
    expect(valueText(true)).toBe('true');
  });
});

function render(node: React.ReactElement): string {
  return renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);
}

describe('组件静态渲染', () => {
  const t = getMessages(RENDER_LOCALE).settings.o5Recipe;

  it('字段组：组名 + 计数，逐字段状态；配置文件锁定写明来源文件；拒绝写入写明原因', () => {
    const groups = groupFields(recipe);
    const o5 = render(<RecipeFieldGroup group="o5" fields={groups.get('o5')!} checked onToggle={() => undefined} />);
    expect(o5).toContain(t.groups.o5);
    expect(o5).toContain(t.groupCounts(1, 2));
    expect(o5).toContain(t.status.write);
    expect(o5).toContain(t.lockedFile('/u/config.json'));
    expect(o5).toContain('/a.wav');
    const other = render(<RecipeFieldGroup group="other" fields={groups.get('other')!} />);
    expect(other).toContain(t.rejectReasons['out-of-scope']);
    expect(other).not.toContain('ant-checkbox');
  });

  it('没有要写字段的组：勾选框禁用', () => {
    const prompts = render(<RecipeFieldGroup group="prompts" fields={groupFields(recipe).get('prompts')!} checked={false} onToggle={() => undefined} />);
    expect(prompts).toContain('ant-checkbox-disabled');
    expect(prompts).toContain(t.groupCounts(0, 1));
  });

  it('失败提示：标题、说明、下一步、技术细节', () => {
    const view = failureView(failure('unreachable', { host: HUB, detail: 'ECONNREFUSED' }), CONTEXT, t);
    const html = render(<RecipeFailureAlert view={view} />);
    const escaped = (text: string) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
    expect(html).toContain(escaped(view.title));
    expect(html).toContain(escaped(view.message));
    expect(html).toContain(escaped(t.nextStep(view.nextStep)));
    expect(html).toContain('ECONNREFUSED');
  });
});
