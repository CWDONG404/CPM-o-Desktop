/**
 * 设置 › 模型与端点 › 就地编辑器的字段列与页脚按钮（手册截图反馈 12-01）：
 * - 字段控件列：每一行的输入框 / 下拉 / 可输入下拉都挂 EDITOR_FIELD_CLASS（models.css 里占满定宽字段列、左缘对齐），
 *   不再各自带内联宽度——「服务商」下拉此前是 220px、右对齐，比上下 280px 的输入框窄，左缘对不齐；前台条目的
 *   TLS / 参考音频语言 / 独立文本通道 / 音色下拉同理；
 * - 「保存」：两个汉字的实心按钮 AntD 会自动插空格（「保 存」），和同排「测试连接」「保存并使用」字距不一 → 关掉；
 *   设置 › 音色 的「选用」（primary ghost）同理。
 * 本仓库前端测试不带 DOM：静态渲染（renderToStaticMarkup）+ MemoryRouter + QueryClientProvider，语言 store 用 seedStore 播种。
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it } from 'vitest';
import { EDITOR_FIELD_CLASS, ModelEntryEditorView, type ModelEntryEditorViewProps } from '../src/components/settings/models/ModelEntryEditor';
import { VoiceCard } from '../src/components/settings/models/voices/VoiceCard';
import type { SavedBrainModel, SavedVoiceEndpoint } from '../src/components/settings/models/savedModels';
import { useLocaleStore, type Locale } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN');
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const noop = (): void => undefined;

const BRAIN: SavedBrainModel = { id: 'bm_a', label: 'DeepSeek 官方', provider: 'deepseek', endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: 'sk-0123456789a1b2', createdAt: 1, updatedAt: 1 };
const OMNI: SavedVoiceEndpoint = { id: 've_5', label: 'v5', provider: 'omni', backendWsUrl: 'wss://h:2/e/x/v1/realtime', dialect: 'semantic-v5', createdAt: 1, updatedAt: 1 };
const LIVE: SavedVoiceEndpoint = { id: 've_l', label: 'Live', provider: 'gpt-live', backendWsUrl: 'wss://gw/v1/live/sessions', dialect: 'gpt-live', createdAt: 1, updatedAt: 1 };

function render(node: JSX.Element, locale: Locale = 'zh-CN'): string {
  seedStore(useLocaleStore, { preference: locale, locale });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

function props(overrides: Partial<ModelEntryEditorViewProps> = {}): ModelEntryEditorViewProps {
  return {
    role: 'brain', mode: 'edit', title: zh.settings.modelsPanel.editor.editTitle(BRAIN.label), draft: BRAIN, errors: {}, secretTyped: '', canSave: true, saving: false, checking: false,
    onPatch: noop, onProviderChange: noop, onVoiceProviderChange: noop, onSecretChange: noop, onClearSecret: noop, onBlur: noop, onBack: noop, onCheck: noop, onSave: noop, onSaveAndUse: noop, onDelete: noop,
    ...overrides,
  };
}

const keysOf = (html: string): string[] => [...html.matchAll(/class="cpm-row[^"]*" data-key="([^"]+)"/g)].map((match) => match[1]!);
function rowOf(html: string, key: string): string {
  const at = html.indexOf(`data-key="${key}"`);
  expect(at, key).toBeGreaterThan(-1);
  const start = html.lastIndexOf('<div class="cpm-row', at);
  const next = html.slice(at).search(/class="cpm-row[" ]/);
  return next === -1 ? html.slice(start) : html.slice(start, at + next);
}
/** 字段区（标题行与页脚之外）。 */
const fieldsOf = (html: string): string => html.slice(html.indexOf('cpm-model-editor-fields'), html.indexOf('cpm-model-editor-foot'));
/** 某个类名的元素开标签（第一个）。 */
function tagWithClass(html: string, cls: string): string {
  const at = html.search(new RegExp(`class="[^"]*\\b${cls}\\b[^"]*"`));
  expect(at, cls).toBeGreaterThan(-1);
  return html.slice(html.lastIndexOf('<', at), html.indexOf('>', at) + 1);
}
/** 页脚里某个按钮的可见文字（去掉标签）。 */
function buttonText(html: string, cls: string): string {
  const open = tagWithClass(html, cls);
  const from = html.indexOf(open) + open.length;
  return html.slice(from, html.indexOf('</button>', from)).replace(/<[^>]+>/g, '');
}

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});

describe('字段控件列：控件同宽、左缘对齐', () => {
  it('后台：服务商下拉与名称 / 端点 / 模型名 / API Key / 备注同挂字段列类名；字段区里不再有内联宽度', () => {
    const html = render(<ModelEntryEditorView {...props()} />);
    for (const key of ['label', 'provider', 'endpoint', 'model', 'apiKey', 'note']) expect(rowOf(html, key), key).toContain(EDITOR_FIELD_CLASS);
    expect(tagWithClass(rowOf(html, 'provider'), 'ant-select')).toContain(EDITOR_FIELD_CLASS);
    expect(fieldsOf(html)).not.toMatch(/style="[^"]*width:\s*\d+px/);
    // 协议是只读徽标，不挂控件类名（它从字段列左缘起排，不拉宽）
    expect(rowOf(html, 'protocol')).not.toContain(EDITOR_FIELD_CLASS);
  });
  it('前台 MiniCPM-o：服务商 / TLS / 参考音频语言 / 独立文本通道下拉都挂字段列类名', () => {
    const html = render(<ModelEntryEditorView {...props({ role: 'voice', title: 'v5', draft: OMNI })} />);
    expect(keysOf(html)).toEqual(expect.arrayContaining(['provider', 'tlsInsecureSkipVerify', 'refAudioLang', 'standaloneEnabled']));
    for (const key of ['label', 'provider', 'backendWsUrl', 'backendToken', 'tlsInsecureSkipVerify', 'refAudioLang', 'standaloneEnabled', 'note']) {
      expect(rowOf(html, key), key).toContain(EDITOR_FIELD_CLASS);
    }
    expect(fieldsOf(html)).not.toMatch(/style="[^"]*width:\s*\d+px/);
  });
  it('前台 GPT-Live：模型名 / 音色可输入下拉同挂字段列类名', () => {
    const html = render(<ModelEntryEditorView {...props({ role: 'voice', title: 'Live', draft: LIVE })} />);
    expect(rowOf(html, 'model')).toContain(EDITOR_FIELD_CLASS);
    expect(rowOf(html, 'voice')).toContain(EDITOR_FIELD_CLASS);
  });
  it('样式表：字段列定宽、左起排，挂类名的控件占满整列', () => {
    const css = readFileSync(new URL('../src/components/settings/models/models.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.cpm-model-editor-fields \.cpm-row-ctl\s*\{[^}]*flex:\s*0 0 var\(--cpm-model-field-width\)[^}]*justify-content:\s*flex-start/);
    expect(css).toMatch(new RegExp(`\\.cpm-model-editor-fields \\.${EDITOR_FIELD_CLASS}\\s*\\{[^}]*width:\\s*100%`));
    expect(css).toMatch(/--cpm-model-field-width:\s*\d+px/);
    // 配方行：摘要 + 文字按钮在定宽列里折行（摘要占满第一行），不把摘要压成几个字
    expect(css).toMatch(/\[data-key='recipe'\] \.cpm-row-ctl\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(css).toMatch(/\[data-key='recipe'\] \.cpm-model-readonly\s*\{[^}]*flex:\s*1 0 100%/);
  });
});

describe('两字按钮不插空格', () => {
  it('编辑器页脚「保存」原样两字，和「测试连接」「保存并使用」同字距', () => {
    const html = render(<ModelEntryEditorView {...props()} />);
    expect(buttonText(html, 'cpm-model-save')).toBe(zh.settings.modelsPanel.editor.save);
    expect(buttonText(html, 'cpm-model-check')).toBe(zh.common.testConnection);
    expect(buttonText(html, 'cpm-model-save-use')).toBe(zh.settings.modelsPanel.editor.saveAndUse);
  });
  it('设置 › 音色「选用」原样两字', () => {
    const card = { key: 'v_1', kind: 'user' as const, id: 'v_1', name: '小王', meta: '录制 · 7.4 秒', inUse: false, canPreview: true, manageable: true };
    const html = renderToStaticMarkup(
      <VoiceCard card={card} words={zh.voices} common={zh.common} playing={false} onPreview={noop} onSelect={noop} onRename={noop} onDelete={noop} />,
    );
    const at = html.indexOf('data-action="select"');
    expect(at).toBeGreaterThan(-1);
    const from = html.indexOf('>', at) + 1;
    expect(html.slice(from, html.indexOf('</button>', from)).replace(/<[^>]+>/g, '')).toBe(zh.voices.card.use);
  });
});
