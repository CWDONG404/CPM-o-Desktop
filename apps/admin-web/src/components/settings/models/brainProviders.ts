/**
 * 后台任务模型的服务商预设（纯数据 + 纯函数，无 React；模型编辑器 ModelEntryEditor / savedModels / 单测共用）。
 *
 * 只放公开服务商 + 自定义 + 本机 Ollama（「开源中性默认」：不内置任何自建 LLM 网关，自建的走配置文件 / 配方）。
 * 预设只预填**草稿**里的端点与模型名（经 ConfigForm.initialValues），不写配置、不碰 API Key；模型名是常见取值示例，用户可改。
 * 协议不是配置项：运行时按模型名判定（core brain/anthropic-client usesAnthropicMessages —— `claude` 前缀，大小写不敏感），
 * 这里的 protocolOf 与之同口径，只用于徽标显示。
 * 显示名在文案包 settings.modelsPanel.brain.providers.<id>（六语），这里不放文字。
 */
import type { ConfigFieldDescriptor } from '../../../types/api';

export type BrainProtocol = 'openai' | 'anthropic';

export type BrainProviderId = 'custom' | 'anthropic' | 'openai' | 'dashscope' | 'deepseek' | 'zhipu' | 'moonshot' | 'ollama';

export interface BrainProviderPreset {
  id: BrainProviderId;
  /** 预填的基地址（custom 为空：不动用户草稿）。 */
  endpoint: string;
  /** 该服务商常规走的协议（徽标用；真实判定仍看模型名）。 */
  protocol: BrainProtocol;
  /** 常见模型名（第一个作为预填默认值；空 = 不预填模型名）。 */
  models: readonly string[];
  /** 是否需要真实 API Key（Ollama 一类无鉴权端点为 false：当前版本仍要求非空，填任意值）。 */
  needsKey: boolean;
}

export const BRAIN_PROVIDERS: readonly BrainProviderPreset[] = [
  { id: 'custom', endpoint: '', protocol: 'openai', models: [], needsKey: true },
  { id: 'anthropic', endpoint: 'https://api.anthropic.com', protocol: 'anthropic', models: ['claude-sonnet-4-5', 'claude-opus-4-1', 'claude-haiku-4-5'], needsKey: true },
  { id: 'openai', endpoint: 'https://api.openai.com/v1', protocol: 'openai', models: ['gpt-4.1', 'gpt-4.1-mini', 'gpt-5'], needsKey: true },
  { id: 'dashscope', endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1', protocol: 'openai', models: ['qwen3-max', 'qwen-plus', 'qwen3-32b'], needsKey: true },
  { id: 'deepseek', endpoint: 'https://api.deepseek.com/v1', protocol: 'openai', models: ['deepseek-chat', 'deepseek-reasoner'], needsKey: true },
  { id: 'zhipu', endpoint: 'https://open.bigmodel.cn/api/paas/v4', protocol: 'openai', models: ['glm-4.5', 'glm-4.5-air'], needsKey: true },
  { id: 'moonshot', endpoint: 'https://api.moonshot.cn/v1', protocol: 'openai', models: ['kimi-k2-0905-preview', 'moonshot-v1-128k'], needsKey: true },
  { id: 'ollama', endpoint: 'http://localhost:11434/v1', protocol: 'openai', models: ['qwen3:8b', 'llama3.1:8b'], needsKey: false },
];

export const DEFAULT_PROVIDER_ID: BrainProviderId = 'custom';

export function providerById(id: string | undefined): BrainProviderPreset {
  return BRAIN_PROVIDERS.find((preset) => preset.id === id) ?? BRAIN_PROVIDERS[0]!;
}

/** 协议判定（与 core usesAnthropicMessages 同口径：claude 前缀、大小写不敏感、首尾空白忽略）。 */
export function protocolOf(model: string | undefined): BrainProtocol {
  return (model ?? '').trim().toLowerCase().startsWith('claude') ? 'anthropic' : 'openai';
}

/** URL 的 host（含端口）；解析失败回 undefined。 */
function hostOf(url: string): string | undefined {
  const text = url.trim();
  if (text === '') return undefined;
  try {
    return new URL(text).host.toLowerCase();
  } catch {
    return undefined;
  }
}

const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0']);

/** 已保存的端点 → 匹配的预设 id（按 host 比对；本机 11434 端口视作 Ollama；都对不上 = custom）。 */
export function inferProvider(endpoint: string): BrainProviderId {
  const host = hostOf(endpoint);
  if (host === undefined) return 'custom';
  for (const preset of BRAIN_PROVIDERS) {
    if (preset.id === 'custom' || preset.id === 'ollama') continue;
    if (hostOf(preset.endpoint) === host) return preset.id;
  }
  const [hostname, port] = host.split(':');
  if (port === '11434' && hostname !== undefined && LOCAL_HOSTS.has(hostname)) return 'ollama';
  return 'custom';
}

/** 选中预设后要预填进草稿的键（custom 为空对象：不动用户填的任何值）。 */
export function presetDraft(preset: BrainProviderPreset): Record<string, string> {
  if (preset.id === 'custom') return {};
  const draft: Record<string, string> = { endpoint: preset.endpoint };
  const model = preset.models[0];
  if (model !== undefined) draft.model = model;
  return draft;
}

/** 「高级设置（N 项）」的 N：该配置面里没在卡上露出的字段数（锁定项也算——老配置面里能看到）。 */
export function advancedCount(fields: readonly Pick<ConfigFieldDescriptor, 'key'>[], shown: readonly string[]): number {
  return fields.filter((field) => !shown.includes(field.key)).length;
}

/** 配置面里某字段的当前字符串值（没有 / 非字符串 → 空串）。 */
export function stringValue(fields: readonly Pick<ConfigFieldDescriptor, 'key' | 'value'>[] | undefined, key: string): string {
  const value = fields?.find((field) => field.key === key)?.value;
  return typeof value === 'string' ? value : '';
}
